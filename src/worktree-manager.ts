import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { resolveExecutable } from './executable-resolver.js';
import fs from 'node:fs';
import path from 'node:path';
import { sha256String } from './isolation.js';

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
  runGit(['--git-dir', mirrorDir, 'worktree', 'remove', worktreeDir]);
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

/**
 * Commits local repair changes inside the isolated worktree ONLY (never pushes, never touches upstream).
 */
export function validateRepairScope(params: { worktreeDir: string; baseCommit: string; targetFile?: string }): void {
  assertOwnedCheckout(path.resolve(params.worktreeDir,'../../mirror.git'), params.worktreeDir);
  if (runGit(['-C',params.worktreeDir,'rev-parse','HEAD']) !== params.baseCommit) throw Error('Worker moved HEAD');
  const allowedTarget = (params.targetFile ?? 'src/lib/date.ts').replace(/\\/g, '/');
  const allowedDir = path.posix.dirname(allowedTarget);
  // Stage tracked & untracked source/test changes, explicitly excluding node_modules
  runGit(['-C', params.worktreeDir, 'check-ignore', '-q', '--', 'node_modules']);
  runGit(['-C', params.worktreeDir, 'add', '--all', '--', '.']);

  const stagedNames = runGit(['-C', params.worktreeDir, 'diff', '--cached', '--name-only']);
  if (!stagedNames) {
    throw new Error('No staged changes to commit in isolated repair worktree.');
  }
  const stats = runGit(['-C', params.worktreeDir, 'diff','--cached','--no-renames','--numstat',params.baseCommit]).split(/\r?\n/);
  let changed = 0;
  for (const row of stats) {
    const [added, deleted, file] = row.split('\t');
    if (!file) continue;
    changed += Number(added) + Number(deleted);
    const normFile = file.replace(/\\/g, '/');
    const lstat = fs.lstatSync(path.join(params.worktreeDir, file));
    if (lstat.isSymbolicLink() || !lstat.isFile()) throw Error('Expected regular non-symlink file');
    if (normFile === allowedTarget) continue;
    // Allow additive test files (new, not in base tree) directly inside allowedDir
    const isInAllowedDir = normFile.startsWith(allowedDir + '/') && !normFile.slice(allowedDir.length + 1).includes('/');
    if (isInAllowedDir && /\.(test|spec)\.(ts|tsx)$/.test(normFile) &&
        !runGit(['-C',params.worktreeDir,'ls-tree',params.baseCommit,'--',file])) {
      continue;
    }
    throw Error('Protected or out-of-scope path: '+file);
  }
  if (!Number.isFinite(changed) || changed > 150 || stats.length > 4) throw Error('Repair exceeds diff policy');
}

export function commitLocalRepair(params: {
  readonly worktreeDir: string;
  readonly baseCommit: string;
  readonly message: string;
  readonly targetFile?: string;
}): {
  readonly headCommit: string;
  readonly patchSha256: string;
  readonly diffStat: string;
  readonly changedFiles: string[];
} {
  validateRepairScope({ worktreeDir: params.worktreeDir, baseCommit: params.baseCommit, targetFile: params.targetFile });
  runGit(['-C', params.worktreeDir, 'commit', '-m', params.message]);

  const headCommit = runGit(['-C', params.worktreeDir, 'rev-parse', 'HEAD']);
  const patchText = runGit(['-C', params.worktreeDir, 'diff', params.baseCommit, headCommit]);
  const diffStat = runGit(['-C', params.worktreeDir, 'diff', '--stat', params.baseCommit, headCommit]);
  const changedFiles = runGit(['-C', params.worktreeDir, 'diff', '--name-only', params.baseCommit, headCommit])
    .split(/\r?\n/)
    .filter(Boolean)
    .map((f) => f.replace(/\\/g, '/'));

  return {
    headCommit,
    patchSha256: sha256String(patchText),
    diffStat,
    changedFiles,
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
