import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { resolveExecutable } from './executable-resolver.js';
import fs from 'node:fs';
import path from 'node:path';
import { sha256String, validatePrAdditiveTestNoTimingAssertions } from './isolation.js';

function assertOwnedCheckout(mirror: string, checkout: string): void {
  const root = fs.realpathSync(path.dirname(mirror));
  const actual = fs.realpathSync(checkout);
  const parent = path.dirname(actual);
  if (fs.lstatSync(checkout).isSymbolicLink() ||
      ![path.join(root,'worktrees'), path.join(root,'replay-checkouts')].includes(parent) ||
      fs.realpathSync(mirror) !== path.join(root,'mirror.git') ||
      !fs.lstatSync(path.join(actual,'.git')).isFile() ||
      fs.realpathSync(runGit(['-C', actual,'rev-parse','--path-format=absolute','--git-common-dir'])) !== fs.realpathSync(mirror)) {
    throw new Error('Refusing unmanaged checkout');
  }
}

function runGit(args: string[], cwd?: string): string {
  const fullArgs = process.platform === 'win32' ? ['-c', 'core.longpaths=true', ...args] : args;
  return execFileSync(resolveExecutable('git'), fullArgs, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

export interface PreparedWorktree {
  readonly mirrorDir: string;
  readonly worktreeDir: string;
  readonly branchName: string;
  readonly baseCommit: string;
}

/**
 * Ensures a local bare mirror of `repoRoot` inside `stateDir` so the read-only reference
 * repository (e.g. `../umami-reference`) is NEVER mutated (not even its `.git/worktrees`).
 */
export function ensureLocalMirror(repoRoot: string, stateDir: string): string {
  const resolvedRepo = path.resolve(repoRoot);
  const mirrorDir = path.resolve(stateDir, 'mirror.git');
  fs.mkdirSync(path.dirname(mirrorDir), { recursive: true });

  if (!fs.existsSync(path.join(mirrorDir, 'HEAD'))) {
    runGit(['clone', '--bare', '--no-hardlinks', resolvedRepo, mirrorDir]);
  } else {
    // Refresh refs from read-only local reference repository
    try {
      runGit(['--git-dir', mirrorDir, 'fetch', '--force', resolvedRepo, 'refs/heads/*:refs/heads/*']);
    } catch {
      // If single commit or detached HEAD in source, fetch HEAD directly
      runGit(['--git-dir', mirrorDir, 'fetch', '--force', resolvedRepo, 'HEAD:refs/heads/nightwatch-base']);
    }
  }

  return mirrorDir;
}

/**
 * Creates or reuses a clean local git worktree on a local branch `nightwatch/<runId>`
 * anchored at `baseCommit`. Optionally links `node_modules` via Windows junction so
 * dependencies resolve without mutating the reference repo.
 */
export function prepareCleanLocalWorktree(params: {
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly runId: string;
  readonly baseCommit: string;
  readonly resetIfExists?: boolean;
}): PreparedWorktree {
  const mirrorDir = ensureLocalMirror(params.repoRoot, params.stateDir);
  const worktreesRoot = path.resolve(params.stateDir, 'worktrees');
  fs.mkdirSync(worktreesRoot, { recursive: true });

  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(params.runId)) throw Error('Invalid run identifier');
  const safeRunId = params.runId;
  const worktreeDir = path.join(worktreesRoot, safeRunId);
  const branchName = `nightwatch/${safeRunId}`;

  if (fs.existsSync(worktreeDir)) {
    assertOwnedCheckout(mirrorDir, worktreeDir);
    if (params.resetIfExists) {
      removeWorktree(mirrorDir, worktreeDir);
    } else {
      linkNodeModulesReadOnly(params.repoRoot, worktreeDir);
      return {
        mirrorDir,
        worktreeDir,
        branchName,
        baseCommit: params.baseCommit,
      };
    }
  }

  // Prune stale worktree metadata in mirror before creating
  runGit(['--git-dir', mirrorDir, 'worktree', 'prune']);

  // Create or reset local branch at baseCommit
  runGit(['--git-dir', mirrorDir, 'branch', '-f', branchName, params.baseCommit]);
  runGit(['--git-dir', mirrorDir, 'worktree', 'add', '--force', worktreeDir, branchName]);

  // Configure local git identity inside the isolated worktree for local-only commits
  runGit(['-C', worktreeDir, 'config', 'user.name', 'Nightwatch Replay Local']);
  runGit(['-C', worktreeDir, 'config', 'user.email', 'nightwatch-replay@local.invalid']);

  linkNodeModulesReadOnly(params.repoRoot, worktreeDir);

  return {
    mirrorDir,
    worktreeDir,
    branchName,
    baseCommit: params.baseCommit,
  };
}

/**
 * Links `repoRoot/node_modules` into `worktreeDir/node_modules` using a directory junction
 * (Windows) or symlink (POSIX) when present and not already existing.
 */
export function linkNodeModulesReadOnly(repoRoot: string, worktreeDir: string): boolean {
  const srcNm = path.join(path.resolve(repoRoot), 'node_modules');
  const dstNm = path.join(path.resolve(worktreeDir), 'node_modules');
  if (!fs.existsSync(srcNm) || fs.existsSync(dstNm)) {
    return fs.existsSync(dstNm);
  }
  try {
    fs.symlinkSync(srcNm, dstNm, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

export function unlinkNodeModulesJunction(worktreeDir: string): void {
  const dstNm = path.join(path.resolve(worktreeDir), 'node_modules');
  try {
    const st = fs.lstatSync(dstNm);
    if (st.isSymbolicLink()) {
      fs.unlinkSync(dstNm);
    }
  } catch {
    // ignore
  }
}

/**
 * Creates a temporary detached worktree at a specific commit SHA for clean differential replay.
 */
export function checkoutDetachedReplayWorktree(params: {
  readonly mirrorDir: string;
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly commit: string;
  readonly tag: string;
}): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(params.tag) || !/^[a-f0-9]{40}$/.test(params.commit)) {
    throw Error('Invalid replay revision or tag');
  }
  const replayRoot = path.resolve(params.stateDir, 'replay-checkouts');
  fs.mkdirSync(replayRoot, { recursive: true });
  const targetDir = path.join(
    replayRoot,
    `${params.tag.slice(0, 12)}-${params.commit.slice(0, 7)}-${crypto.randomBytes(3).toString('hex')}`,
  );

  runGit(['--git-dir', params.mirrorDir, 'worktree', 'prune']);
  runGit(['--git-dir', params.mirrorDir, 'worktree', 'add', '--detach', '--force', targetDir, params.commit]);
  linkNodeModulesReadOnly(params.repoRoot, targetDir);
  return targetDir;
}

export function removeWorktree(mirrorDir: string, worktreeDir: string): void {
  if (!fs.existsSync(worktreeDir)) return;
  assertOwnedCheckout(mirrorDir, worktreeDir);
  unlinkNodeModulesJunction(worktreeDir);
  const lockFile = path.join(mirrorDir, 'worktrees', path.basename(worktreeDir), 'locked');
  if (fs.existsSync(lockFile)) {
    try {
      runGit(['--git-dir', mirrorDir, 'worktree', 'unlock', worktreeDir]);
    } catch {
      // best-effort unlock
    }
  }
  runGit(['--git-dir', mirrorDir, 'worktree', 'remove', '--force', '--force', worktreeDir]);
}

export function getWorktreeChangedFiles(worktreeDir: string): string[] {
  const out = runGit(['-C', worktreeDir, 'status', '--porcelain=v1']);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.slice(3).trim().replace(/\\/g, '/'));
}

export function resetWorktreeHard(worktreeDir: string, commit: string): void {
  assertOwnedCheckout(path.resolve(worktreeDir,'../../mirror.git'), worktreeDir);
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error('Invalid baseline');
  runGit(['-C', worktreeDir, 'reset', '--hard', commit]);
  runGit(['-C', worktreeDir, 'clean', '-fd', '-e', 'node_modules']);
}

export const DIFF_POLICY_MAX_PRODUCTION_LINES = 150;
export const DIFF_POLICY_MAX_ADDITIVE_TEST_LINES = 300;
export const DIFF_POLICY_MAX_FILES = 4;

/**
 * Validates repair scope inside the isolated worktree.
 * Diff policy rule:
 * - Production source changes: at most 150 changed lines (insertions + deletions).
 * - Additive regression test files (new files not present in baseCommit): counted separately,
 *   at most 300 changed lines across new test files.
 * - Pre-existing test/spec files may NEVER be modified or deleted.
 */
export function validateRepairScope(params: {
  worktreeDir: string;
  baseCommit: string;
  targetFile?: string;
  allowedTargetFiles?: readonly string[];
  allowedAdditiveTestPath?: string;
}): { readonly productionLines: number; readonly additiveTestLines: number; readonly totalFiles: number } {
  assertOwnedCheckout(path.resolve(params.worktreeDir, '../../mirror.git'), params.worktreeDir);
  if (runGit(['-C', params.worktreeDir, 'rev-parse', 'HEAD']) !== params.baseCommit) {
    throw new Error('Worker moved HEAD');
  }
  const allowedTargets = new Set<string>(
    (params.allowedTargetFiles && params.allowedTargetFiles.length > 0
      ? params.allowedTargetFiles
      : [params.targetFile ?? 'src/lib/date.ts']
    ).map((f) => f.replaceAll('\\', '/')),
  );
  const allowedDirs = new Set(Array.from(allowedTargets).map((f) => path.posix.dirname(f)));
  const explicitAdditive = params.allowedAdditiveTestPath?.replaceAll('\\', '/') ?? null;

  // Stage tracked & untracked source/test changes, explicitly excluding node_modules
  runGit(['-C', params.worktreeDir, 'check-ignore', '-q', '--', 'node_modules']);
  runGit(['-C', params.worktreeDir, 'add', '--all', '--', '.']);

  const stagedNames = runGit(['-C', params.worktreeDir, 'diff', '--cached', '--name-only']);
  if (!stagedNames) {
    throw new Error('No staged changes to commit in isolated repair worktree.');
  }
  const stats = runGit([
    '-C',
    params.worktreeDir,
    'diff',
    '--cached',
    '--no-renames',
    '--numstat',
    params.baseCommit,
  ])
    .split(/\r?\n/)
    .filter(Boolean);

  let productionLines = 0;
  let additiveTestLines = 0;
  for (const row of stats) {
    const [added, deleted, file] = row.split('\t');
    if (!file) continue;
    const lineDelta = Number(added) + Number(deleted);
    if (!Number.isFinite(lineDelta)) {
      throw new Error(`Repair exceeds diff policy: non-text diff in ${file}`);
    }
    const normFile = file.replaceAll('\\', '/');
    const lstat = fs.lstatSync(path.join(params.worktreeDir, file));
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new Error('Expected regular non-symlink file');
    }

    const isTestFile = /\.(test|spec)\.(ts|tsx|js|jsx|mts|mjs)$/.test(normFile);
    const existsInBase = Boolean(
      runGit(['-C', params.worktreeDir, 'ls-tree', params.baseCommit, '--', file]),
    );

    if (isTestFile && existsInBase) {
      throw new Error(`Protected or out-of-scope path: ${file}`);
    }

    if (allowedTargets.has(normFile) && !isTestFile) {
      productionLines += lineDelta;
      continue;
    }

    // Allow additive test files (new, not in base tree) directly inside an allowedDir or at explicitAdditive
    const inAllowedDir = Array.from(allowedDirs).some(
      (dir) =>
        normFile.startsWith(`${dir}/`) && !normFile.slice(dir.length + 1).includes('/'),
    );
    const matchesExplicitAdditive = explicitAdditive !== null && normFile === explicitAdditive;
    if (isTestFile && !existsInBase && (inAllowedDir || matchesExplicitAdditive)) {
      const testContent = fs.readFileSync(path.join(params.worktreeDir, file), 'utf8');
      const timingCheck = validatePrAdditiveTestNoTimingAssertions(testContent);
      if (!timingCheck.ok) {
        throw new Error(
          `Refusing to commit additive PR test file '${normFile}': ${timingCheck.reason}`,
        );
      }
      additiveTestLines += lineDelta;
      continue;
    }

    throw new Error(`Protected or out-of-scope path: ${file}`);
  }

  if (
    productionLines > DIFF_POLICY_MAX_PRODUCTION_LINES ||
    additiveTestLines > DIFF_POLICY_MAX_ADDITIVE_TEST_LINES ||
    stats.length > DIFF_POLICY_MAX_FILES
  ) {
    throw new Error(
      `Repair exceeds diff policy (production=${productionLines}/${DIFF_POLICY_MAX_PRODUCTION_LINES}, additiveTests=${additiveTestLines}/${DIFF_POLICY_MAX_ADDITIVE_TEST_LINES}, files=${stats.length}/${DIFF_POLICY_MAX_FILES})`,
    );
  }

  return { productionLines, additiveTestLines, totalFiles: stats.length };
}

export function commitLocalRepair(params: {
  readonly worktreeDir: string;
  readonly baseCommit: string;
  readonly message: string;
  readonly targetFile?: string;
  readonly allowedTargetFiles?: readonly string[];
  readonly allowedAdditiveTestPath?: string;
}): {
  readonly headCommit: string;
  readonly patchSha256: string;
  readonly diffStat: string;
  readonly changedFiles: string[];
  readonly productionLines: number;
  readonly additiveTestLines: number;
} {
  const scope = validateRepairScope({
    worktreeDir: params.worktreeDir,
    baseCommit: params.baseCommit,
    targetFile: params.targetFile,
    allowedTargetFiles: params.allowedTargetFiles,
    allowedAdditiveTestPath: params.allowedAdditiveTestPath,
  });
  runGit(['-C', params.worktreeDir, 'commit', '-m', params.message]);

  const headCommit = runGit(['-C', params.worktreeDir, 'rev-parse', 'HEAD']);
  const patchText = runGit(['-C', params.worktreeDir, 'diff', params.baseCommit, headCommit]);
  const diffStat = runGit(['-C', params.worktreeDir, 'diff', '--stat', params.baseCommit, headCommit]);
  const changedFiles = runGit(['-C', params.worktreeDir, 'diff', '--name-only', params.baseCommit, headCommit])
    .split(/\r?\n/)
    .filter(Boolean)
    .map((f) => f.replaceAll('\\', '/'));

  return {
    headCommit,
    patchSha256: sha256String(patchText),
    diffStat,
    changedFiles,
    productionLines: scope.productionLines,
    additiveTestLines: scope.additiveTestLines,
  };
}

export function commitExistsInMirror(mirrorDir: string, commit: string): boolean {
  try {
    const type = runGit(['--git-dir', mirrorDir, 'cat-file', '-t', commit]);
    return type === 'commit';
  } catch {
    return false;
  }
}
