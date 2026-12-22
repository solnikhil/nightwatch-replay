import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { inferLegacyEvidenceKind } from './evidence-freezer.js';
import { compareByText } from './drift-text.js';
import { resolveExecutable } from './executable-resolver.js';
import { probeS8786TargetFunction } from './input-minimizer.js';
import type { NightwatchLedgerStore } from './ledger-store.js';
import type {
  DriftOutcome,
  DriftOutcomeRecord,
  EvidenceKind,
  FrozenEvidenceBundle,
  StaticFinding,
} from './types.js';
import { runIndependentEvidenceCheck, runVitestFiles } from './verifier.js';
import { ProcessTreeRegistry } from './win-process-tree.js';
import { checkoutDetachedReplayWorktree, removeWorktree } from './worktree-manager.js';

/** One receipt-bearing PR to keep re-checking against moving upstream. */
export interface DriftSubject {
  /** Stable identifier for the PR (any string, e.g. a number or branch name). */
  readonly prId: string;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly bundle: FrozenEvidenceBundle;
  /** Public test files (repo-relative) that must keep passing. */
  readonly publicTestFiles?: readonly string[];
}

export interface DriftEnvironment {
  /** Bare git dir named `mirror.git` (worktree-manager only manages checkouts of such a mirror). */
  readonly gitDir: string;
  /** Checkout whose node_modules is linked into worktrees (optional). */
  readonly repoRoot?: string;
  readonly processRegistry?: ProcessTreeRegistry;
  readonly timeoutMs?: number;
}

function git(
  gitDir: string,
  args: readonly string[],
  env?: Record<string, string>,
): { status: number; stdout: string; stderr: string } {
  const full = [
    ...(process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []),
    '--git-dir',
    gitDir,
    ...args,
  ];
  const res = spawnSync(resolveExecutable('git'), full, {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    env: env ? { ...process.env, ...env } : process.env,
  });
  if (res.error) throw res.error;
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function gitOk(gitDir: string, args: readonly string[], env?: Record<string, string>): string {
  const res = git(gitDir, args, env);
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr.trim()}`);
  }
  return res.stdout.trim();
}

function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

/** First-parent commits reachable from `ref` after `cursor`, oldest first. */
export function listUpstreamCommits(params: {
  readonly gitDir: string;
  readonly ref: string;
  readonly cursor: string;
}): string[] {
  return lines(
    gitOk(params.gitDir, [
      'rev-list',
      '--first-parent',
      '--reverse',
      `${params.cursor}..${params.ref}`,
    ]),
  );
}

/** Commits are immutable, so a file list for a commit pair is computed once and shared across PRs. */
const changedFilesCache = new Map<string, readonly string[]>();
const CHANGED_FILES_CACHE_MAX = 4000;

function changedFilesBetween(gitDir: string, from: string, to: string): string[] {
  const key = `${gitDir}\0${from}\0${to}`;
  let hit = changedFilesCache.get(key);
  if (!hit) {
    hit = lines(gitOk(gitDir, ['diff', '--name-only', '--no-renames', from, to])).map((f) =>
      f.replaceAll('\\', '/'),
    );
    if (changedFilesCache.size >= CHANGED_FILES_CACHE_MAX) changedFilesCache.clear();
    changedFilesCache.set(key, hit);
  }
  return [...hit];
}

/** Number of cached changed-file lists; lets tests prove one upstream step is computed once. */
export function changedFilesCacheSize(): number {
  return changedFilesCache.size;
}

/** Whether the original base function is slow under the benchmark probe; one measurement per PR. */
const baseControlCache = new Map<string, { readonly slow: boolean; readonly why: string }>();

const ENV_FAILURE =
  /timed out|spawn error|Cannot find (module|package)|ERR_MODULE_NOT_FOUND|ERR_REQUIRE|ERR_UNKNOWN|ERR_INVALID|SyntaxError|ENOENT|EPERM|EACCES|not available|integrity check failed/i;

type Judgement =
  | { readonly verdict: 'pass' }
  | { readonly verdict: 'fail'; readonly note: string }
  | { readonly verdict: 'inconclusive'; readonly reason: string };

function judgeEvidence(
  run: { passed: boolean; exitCode: number; output: string },
  bundle: FrozenEvidenceBundle,
  kind: EvidenceKind,
): Judgement {
  if (run.exitCode !== 0 && run.exitCode !== 1) {
    return {
      verdict: 'inconclusive',
      reason: `evidence did not run to a verdict (exit ${run.exitCode}): ${run.output.slice(-200)}`,
    };
  }
  let data: {
    findingId?: string;
    total?: number;
    passed?: number;
    failed?: number;
    runs?: number;
    failures?: number;
    results?: Array<{ passed: boolean; error?: string }>;
  };
  try {
    data = JSON.parse(run.output);
  } catch {
    return { verdict: 'inconclusive', reason: `evidence output is not structured: ${run.output.slice(-200)}` };
  }
  if (data.findingId !== bundle.findingId) {
    return { verdict: 'inconclusive', reason: 'evidence output does not match the frozen finding' };
  }
  if (kind === 'rerun_statistics') {
    if (typeof data.runs !== 'number' || typeof data.failures !== 'number' || data.runs < 1) {
      return { verdict: 'inconclusive', reason: 'rerun statistics output malformed' };
    }
    return data.failures === 0 && run.exitCode === 0
      ? { verdict: 'pass' }
      : { verdict: 'fail', note: `${data.failures}/${data.runs} reruns failed` };
  }
  const results = data.results;
  if (typeof data.total !== 'number' || data.total < 1 || !Array.isArray(results) || results.length !== data.total) {
    return { verdict: 'inconclusive', reason: 'evidence output has no usable results' };
  }
  if (run.exitCode === 0) {
    return data.failed === 0 && results.every((r) => r.passed === true)
      ? { verdict: 'pass' }
      : { verdict: 'inconclusive', reason: 'evidence exit code and results disagree' };
  }
  const failed = results.filter((r) => r.passed === false);
  if (failed.length === 0 || failed.some((r) => typeof r.error !== 'string' || r.error.length === 0)) {
    return { verdict: 'inconclusive', reason: 'evidence failed without an assertion error' };
  }
  const envErr = failed.find((r) => ENV_FAILURE.test(r.error ?? ''));
  if (envErr) {
    return { verdict: 'inconclusive', reason: `evidence hit an environment error: ${(envErr.error ?? '').slice(0, 200)}` };
  }
  return { verdict: 'fail', note: `${failed.length} evidence case(s) failed by assertion` };
}

function judgePublicTests(run: { passed: boolean; exitCode: number; output: string }): Judgement {
  if (run.passed) return { verdict: 'pass' };
  if (run.exitCode !== 1 || ENV_FAILURE.test(run.output)) {
    return { verdict: 'inconclusive', reason: `public tests could not be judged (exit ${run.exitCode}): ${run.output.slice(-200)}` };
  }
  return { verdict: 'fail', note: 'public tests failed' };
}

function normalizeWs(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function readLocator(bundle: FrozenEvidenceBundle): { file: string | null; snippet: string | null } {
  try {
    const f = JSON.parse(fs.readFileSync(bundle.findingJsonPath, 'utf8')) as {
      file?: string;
      evidenceSnippet?: string;
    };
    return { file: f.file ?? null, snippet: f.evidenceSnippet ?? null };
  } catch {
    return { file: null, snippet: null };
  }
}

const S8786_RULE = 'typescript:S8786';

/** How an outcome was decided; recorded in the outcome detail and shown in the report. */
export type DriftMethod = 'function_benchmark' | 'frozen_evidence' | 'text_comparison' | 'public_tests';

function readSelectedFinding(bundle: FrozenEvidenceBundle): StaticFinding | null {
  try {
    const f = JSON.parse(fs.readFileSync(bundle.findingJsonPath, 'utf8')) as { selectedFinding?: StaticFinding };
    return f.selectedFinding && typeof f.selectedFinding.file === 'string' ? f.selectedFinding : null;
  } catch {
    return null;
  }
}

function existsAtCommit(gitDir: string, commit: string, file: string): boolean {
  return git(gitDir, ['cat-file', '-e', `${commit}:${file.replaceAll('\\', '/')}`]).status === 0;
}

interface Verdict {
  readonly outcome: DriftOutcome;
  readonly method: DriftMethod;
  readonly reason: string;
  readonly executed: boolean;
  readonly inconclusiveKind?: 'transient' | 'settled';
  readonly detail?: Record<string, unknown>;
}

export interface CarryContext {
  /** Last upstream commit already judged (the PR base when nothing was checked yet). */
  readonly lastChecked: string;
  /** Effective outcome at that commit (null when it is the original receipt base). */
  readonly lastOutcome: DriftOutcome | null;
  /** Last commit where something was actually executed. */
  readonly lastExecutedCommit: string;
  /** Kind of the last outcome when it was inconclusive. */
  readonly lastInconclusiveKind?: 'transient' | 'settled' | null;
}

const SETTLED_REASON = /Cannot find (module|package)|ERR_MODULE_NOT_FOUND/i;
const MANIFEST_FILE = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$/;

/** Settled reasons persist until something relevant changes; everything else is retried. */
function classifyReason(reason: string): 'transient' | 'settled' {
  return SETTLED_REASON.test(reason) ? 'settled' : 'transient';
}

function describeJudgement(j: Judgement): string {
  if (j.verdict === 'pass') return 'pass';
  return j.verdict === 'fail' ? `fail (${j.note})` : `inconclusive (${j.reason})`;
}

function makeRecord(
  subject: DriftSubject,
  upstreamCommit: string,
  kind: EvidenceKind,
  outcome: DriftOutcome,
  extra: {
    executed: boolean;
    evidenceRan?: boolean;
    reason?: string | null;
    conflictFiles?: readonly string[];
    carriedFromCommit?: string | null;
    carriedFromOutcome?: DriftOutcome | null;
    inconclusiveKind?: 'transient' | 'settled' | null;
    detail?: Record<string, unknown>;
  },
): DriftOutcomeRecord {
  const claims =
    kind === 'behavioral_replay' &&
    extra.executed &&
    extra.evidenceRan === true &&
    (outcome === 'obsolete' || outcome === 'still_valid' || outcome === 'broken');
  return {
    prId: subject.prId,
    prHead: subject.headCommit,
    baseCommit: subject.baseCommit,
    upstreamCommit,
    outcome,
    evidenceKind: kind,
    executed: extra.executed,
    claimsBehavioralReplay: claims,
    reason: extra.reason ?? null,
    conflictFiles: extra.conflictFiles ?? [],
    carriedFromCommit: extra.carriedFromCommit ?? null,
    carriedFromOutcome: extra.carriedFromOutcome ?? null,
    inconclusiveKind: extra.inconclusiveKind ?? null,
    detail: extra.detail ?? {},
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Judges one receipt-bearing PR against one new upstream commit and returns exactly one outcome.
 * Every worktree created is removed, including after errors.
 */
export async function checkDrift(params: {
  readonly env: DriftEnvironment;
  readonly subject: DriftSubject;
  readonly upstreamCommit: string;
  readonly carry?: CarryContext;
}): Promise<DriftOutcomeRecord> {
  const { env, subject } = params;
  const gitDir = path.resolve(env.gitDir);
  const upstream = gitOk(gitDir, ['rev-parse', '--verify', `${params.upstreamCommit}^{commit}`]);
  const kind = inferLegacyEvidenceKind({
    evidenceKind: subject.bundle.evidenceKind,
    findingId: subject.bundle.findingId,
    ruleId: subject.bundle.minimization?.ruleId ?? null,
  });
  // True once any evidence or public test run was started, so records say truthfully what ran.
  let ran = false;
  // Public tests: only files that exist on the upstream commit are run; what ran is recorded in every outcome.
  const pubAll = subject.publicTestFiles ?? [];
  let pubFilesMemo: string[] | null = null;
  const pub = {
    // Looked up only when tests are about to run or an outcome needs the list (one git process per file).
    get files(): string[] {
      return (pubFilesMemo ??= pubAll.filter((f) => existsAtCommit(gitDir, upstream, f)));
    },
    ran: false,
    result: 'not_run',
  };
  const pubDetail = () => ({
    publicTestFilesRan: pub.ran ? pub.files : [],
    publicTestFilesSkipped: pub.ran || pubFilesMemo ? pubAll.filter((f) => !pub.files.includes(f)) : [...pubAll],
    publicTestsRan: pub.ran,
    publicTestsResult: pub.result,
  });
  const rec = (
    outcome: DriftOutcome,
    method: DriftMethod,
    e: Parameters<typeof makeRecord>[4],
  ): DriftOutcomeRecord =>
    makeRecord(subject, upstream, kind, outcome, { ...e, detail: { method, ...pubDetail(), ...(e.detail ?? {}) } });
  const inconclusive = (reason: string, opts?: { kind?: 'transient' | 'settled'; method?: DriftMethod }) =>
    rec('inconclusive', opts?.method ?? 'frozen_evidence', {
      executed: ran,
      reason,
      inconclusiveKind: opts?.kind ?? classifyReason(reason),
    });

  const prFiles = changedFilesBetween(gitDir, subject.baseCommit, subject.headCommit);

  // 1. carried_forward: nothing the PR touches moved since the last checked commit.
  const carry = params.carry;
  if (carry && !(carry.lastOutcome === 'inconclusive' && carry.lastInconclusiveKind !== 'settled')) {
    const settled = carry.lastOutcome === 'inconclusive';
    const moved = changedFilesBetween(gitDir, carry.lastChecked, upstream);
    const movedSet = new Set(moved);
    const prMoved = prFiles.some((f) => movedSet.has(f));
    const manifestMoved = settled && moved.some((f) => MANIFEST_FILE.test(f));
    if (!prMoved && !manifestMoved) {
      return makeRecord(subject, upstream, kind, 'carried_forward', {
        executed: false,
        reason: settled
          ? 'settled inconclusive reason still applies: no PR file or dependency manifest changed; nothing was run'
          : 'none of the PR changed files differ since the last checked commit; nothing was run',
        carriedFromCommit: carry.lastExecutedCommit,
        carriedFromOutcome: carry.lastOutcome,
        inconclusiveKind: settled ? 'settled' : null,
      });
    }
  }

  // 2. conflict
  const mt = git(gitDir, ['merge-tree', '--write-tree', '--name-only', upstream, subject.headCommit]);
  if (mt.status !== 0 && mt.status !== 1) {
    return inconclusive(`git merge-tree failed (${mt.status}): ${mt.stderr.trim().slice(0, 200)}`);
  }
  const mtLines = mt.stdout.split(/\r?\n/);
  const treeOid = (mtLines[0] ?? '').trim();
  if (mt.status === 1) {
    const files: string[] = [];
    for (const l of mtLines.slice(1)) {
      if (l.trim() === '') break;
      files.push(l.trim().replaceAll('\\', '/'));
    }
    return makeRecord(subject, upstream, kind, 'conflict', {
      executed: false,
      reason: 'PR no longer merges into the upstream commit',
      conflictFiles: [...new Set(files)],
    });
  }
  if (!/^[a-f0-9]{40}$/.test(treeOid)) {
    return inconclusive('git merge-tree returned no tree id');
  }

  // 3. execute frozen evidence on upstream and merged trees
  const identity = {
    GIT_AUTHOR_NAME: 'Nightwatch Drift',
    GIT_AUTHOR_EMAIL: 'drift@local.invalid',
    GIT_COMMITTER_NAME: 'Nightwatch Drift',
    GIT_COMMITTER_EMAIL: 'drift@local.invalid',
  };
  const mergedCommit = gitOk(
    gitDir,
    ['commit-tree', treeOid, '-p', upstream, '-p', subject.headCommit, '-m', 'nightwatch drift merged tree'],
    identity,
  );

  const stateDir = path.dirname(gitDir);
  const registry = env.processRegistry ?? new ProcessTreeRegistry();
  const timeoutMs = env.timeoutMs ?? 60_000;
  const repoRoot = env.repoRoot ?? stateDir;
  const created: string[] = [];
  const checkout = (commit: string, tag: string): string => {
    const dir = checkoutDetachedReplayWorktree({ mirrorDir: gitDir, repoRoot, stateDir, commit, tag });
    created.push(dir);
    return dir;
  };

  try {
    const upDir = checkout(upstream, 'drift-up');
    let mergedMemo: string | null = null;
    const getMerged = (): string => (mergedMemo ??= checkout(mergedCommit, 'drift-merged'));
    const disagreeText = (what: string, first: Judgement, repeat: Judgement) =>
      `repeat run disagreed before recording ${what}: first=${describeJudgement(first)}; repeat=${describeJudgement(repeat)}`;

    type PublicResult =
      | { readonly kind: 'none' | 'ok' | 'broken' | 'fails_upstream' }
      | { readonly kind: 'inconclusive' | 'flaky'; readonly reason: string };
    const runPublic = async (mergedDir: string): Promise<PublicResult> => {
      if (pub.files.length === 0) {
        pub.result = 'no_files';
        return { kind: 'none' };
      }
      pub.ran = true;
      ran = true;
      const run = async (dir: string): Promise<Judgement> =>
        judgePublicTests(
          await runVitestFiles({ worktreeDir: dir, testFiles: pub.files, processRegistry: registry, timeoutMs }),
        );
      const mPub = await run(mergedDir);
      if (mPub.verdict === 'inconclusive') {
        pub.result = 'inconclusive';
        return { kind: 'inconclusive', reason: mPub.reason };
      }
      if (mPub.verdict === 'pass') {
        pub.result = 'pass';
        return { kind: 'ok' };
      }
      const uPub = await run(upDir);
      if (uPub.verdict === 'inconclusive') {
        pub.result = 'inconclusive';
        return { kind: 'inconclusive', reason: uPub.reason };
      }
      if (uPub.verdict === 'fail') {
        pub.result = 'fail_also_upstream';
        return { kind: 'fails_upstream' };
      }
      const mAgain = await run(mergedDir);
      if (mAgain.verdict !== 'fail') {
        pub.result = 'flaky';
        return { kind: 'flaky', reason: disagreeText('broken', mPub, mAgain) };
      }
      const uAgain = await run(upDir);
      if (uAgain.verdict !== 'pass') {
        pub.result = 'flaky';
        return { kind: 'flaky', reason: disagreeText('broken', uPub, uAgain) };
      }
      pub.result = 'fail_merged_only';
      return { kind: 'broken' };
    };

    let benchmarkFallback: string | null = null;
    /** Real-function benchmark for S8786 findings; null when the function cannot run standalone. */
    const functionBenchmark = async (): Promise<Verdict | null> => {
      const selected = readSelectedFinding(subject.bundle);
      const isS8786 = selected?.ruleId === S8786_RULE || subject.bundle.minimization?.ruleId === S8786_RULE;
      if (!isS8786 || !selected) return null;
      const baseDir = checkout(subject.baseCommit, 'drift-base');
      const probe = (dir: string) =>
        probeS8786TargetFunction({
          regexSourceDir: baseDir,
          treeDir: dir,
          finding: selected,
          processRegistry: registry,
          timeoutMs,
        });
      const u = await probe(upDir);
      if (u.status === 'not_runnable') return null;
      ran = true;
      const note = ' (the real function was timed; the original receipt is not claimed to be a behavioral replay)';
      const fb = (outcome: DriftOutcome, reason: string, extra: Partial<Verdict> = {}): Verdict => ({
        outcome,
        method: 'function_benchmark',
        reason: reason + note,
        executed: true,
        ...extra,
      });
      const noisy = (why: string) => fb('inconclusive', why, { inconclusiveKind: 'transient' });
      // Control: the original base function must be slow under the same probe, otherwise these inputs
      // do not trigger the defect there and a verdict from them would mean nothing.
      const controlKey = `${gitDir}\0${subject.prId}\0${subject.baseCommit}\0${subject.headCommit}`;
      let control = baseControlCache.get(controlKey);
      if (!control) {
        const b = await probe(baseDir);
        control =
          b.status === 'measured'
            ? { slow: b.growth.superLinear, why: b.growth.reason }
            : { slow: false, why: `the base function could not be timed: ${b.reason}` };
        baseControlCache.set(controlKey, control);
      }
      if (!control.slow) {
        benchmarkFallback = `benchmark control failed: the original base function is not slow under the same probe (${control.why}), so the inputs do not trigger the defect there; fell back to text comparison`;
        return null;
      }
      if (!u.growth.superLinear) {
        const again = await probe(upDir);
        if (again.status === 'measured' && !again.growth.superLinear) {
          return fb('obsolete', 'the flagged function is already linear on upstream without the PR', {
            detail: { upstreamTiming: u.growth.reason },
          });
        }
        return noisy('repeat timing on upstream disagreed with the first run');
      }
      const mergedDir = getMerged();
      const m = await probe(mergedDir);
      if (m.status === 'not_runnable') return noisy(`function could not be timed on the merged tree: ${m.reason}`);
      const again = await probe(mergedDir);
      if (again.status !== 'measured' || again.growth.superLinear !== m.growth.superLinear) {
        return noisy('repeat timing on the merged tree disagreed with the first run');
      }
      const detail = { upstreamTiming: u.growth.reason, mergedTiming: m.growth.reason };
      return m.growth.superLinear
        ? fb('broken', 'the flagged function is slow on upstream and still slow on the merged tree', { detail })
        : fb('still_valid', 'the flagged function is slow on upstream and linear on the merged tree', { detail });
    };

    const textVerdict = (): Verdict => {
      const c = compareByText({
        gitDir,
        baseCommit: subject.baseCommit,
        headCommit: subject.headCommit,
        upstream,
        merged: mergedCommit,
      });
      const why = benchmarkFallback ? `${benchmarkFallback}; ${c.reason}` : c.reason;
      const detail = { ...c.detail, ...(benchmarkFallback ? { benchmarkFallback } : {}) };
      return c.verdict === 'still_valid'
        ? { outcome: 'still_valid', method: 'text_comparison', reason: why, executed: false, detail }
        : {
            outcome: 'inconclusive',
            method: 'text_comparison',
            reason: why,
            executed: false,
            inconclusiveKind: 'settled',
            detail,
          };
    };

    /** Applies the public tests to a judgement that did not itself run upstream's tests. */
    const withPublicTests = async (v: Verdict): Promise<DriftOutcomeRecord> => {
      const eligible = v.outcome === 'still_valid' || (v.method === 'text_comparison' && v.outcome === 'inconclusive');
      if (eligible) {
        const p = await runPublic(getMerged());
        if (p.kind === 'broken') {
          return rec('broken', 'public_tests', {
            executed: true,
            reason: 'public tests pass upstream but fail on the merged tree',
          });
        }
        if (p.kind === 'flaky') return inconclusive(p.reason, { kind: 'transient', method: 'public_tests' });
      }
      let reason = v.reason;
      if (v.method === 'text_comparison' && pub.ran) {
        // The text comparison alone executed nothing; the public tests did. Say which part was which.
        reason =
          `${reason.replace(/,? ?nothing was executed\)/, ')')}; ` +
          `part 1 (verdict) was text comparison only and executed nothing; part 2 ran the public tests on the merged tree (result: ${pub.result})`;
      }
      return rec(v.outcome, v.method, {
        executed: v.executed || pub.ran,
        reason,
        inconclusiveKind: v.inconclusiveKind ?? null,
        detail: { ...(v.detail ?? {}), ...(v.method === 'text_comparison' && pub.ran ? { textPart: 'verdict', testsPart: 'public_tests_ran' } : {}) },
      });
    };

    const benchmark = await functionBenchmark();
    if (benchmark) return await withPublicTests(benchmark);
    // Static receipts hold text-search evidence tied to one commit; it is never executed on another commit.
    if (kind === 'static_recheck') return await withPublicTests(textVerdict());

    const locator = readLocator(subject.bundle);
    if (locator.file) {
      const abs = path.join(upDir, locator.file);
      if (!fs.existsSync(abs)) {
        return inconclusive(`evidence target ${locator.file} no longer exists upstream (evidence line not locatable)`, { kind: 'settled' });
      }
    }
    const runEv = async (dir: string): Promise<Judgement> => {
      ran = true;
      const r = await runIndependentEvidenceCheck({
        worktreeDir: dir,
        evidence: subject.bundle,
        processRegistry: registry,
        timeoutMs,
      });
      return judgeEvidence(r, subject.bundle, kind);
    };
    const disagree = (what: string, first: Judgement, repeat: Judgement) =>
      inconclusive(disagreeText(what, first, repeat), { kind: 'transient' });

    const upJ = await runEv(upDir);
    if (upJ.verdict === 'inconclusive') return inconclusive(upJ.reason);
    if (upJ.verdict === 'pass') {
      const again = await runEv(upDir);
      if (again.verdict !== 'pass') return disagree('obsolete', upJ, again);
      return rec('obsolete', 'frozen_evidence', {
        executed: true,
        evidenceRan: true,
        reason: 'frozen evidence passes on upstream without the PR',
      });
    }
    if (locator.file && locator.snippet) {
      const text = fs.readFileSync(path.join(upDir, locator.file), 'utf8');
      if (!normalizeWs(text).includes(normalizeWs(locator.snippet))) {
        return inconclusive(
          `evidence line no longer locatable in ${locator.file} upstream, so the failure cannot be attributed`,
          { kind: 'settled' },
        );
      }
    }

    const mergedDir = getMerged();
    const mJ = await runEv(mergedDir);
    if (mJ.verdict === 'inconclusive') return inconclusive(mJ.reason);
    if (mJ.verdict === 'fail') {
      const again = await runEv(mergedDir);
      if (again.verdict !== 'fail') return disagree('broken', mJ, again);
      return rec('broken', 'frozen_evidence', {
        executed: true,
        evidenceRan: true,
        reason: `frozen evidence fails on the merged tree (${mJ.note})`,
      });
    }

    const p = await runPublic(mergedDir);
    if (p.kind === 'inconclusive') return inconclusive(p.reason);
    if (p.kind === 'flaky') return inconclusive(p.reason, { kind: 'transient' });
    if (p.kind === 'broken') {
      return rec('broken', 'public_tests', {
        executed: true,
        evidenceRan: true,
        reason: 'public tests pass upstream but fail on the merged tree',
      });
    }
    if (p.kind === 'fails_upstream') {
      return rec('still_valid', 'frozen_evidence', {
        executed: true,
        evidenceRan: true,
        reason: 'evidence fails upstream and passes merged; public tests also fail upstream',
        detail: { publicTestsFailUpstream: true },
      });
    }
    return rec('still_valid', 'frozen_evidence', {
      executed: true,
      evidenceRan: true,
      reason: 'evidence fails on upstream and passes on the merged tree',
    });
  } catch (err) {
    return inconclusive(`drift check errored: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    for (const dir of created.reverse()) {
      try {
        removeWorktree(gitDir, dir);
      } catch {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          git(gitDir, ['worktree', 'prune']);
        } catch {
          // best effort; nothing more can be done
        }
      }
    }
  }
}

export interface DriftRunSummary {
  readonly checked: number;
  readonly skippedAlreadyRecorded: number;
  readonly outcomes: readonly DriftOutcomeRecord[];
  readonly stepsProcessed: number;
}

/**
 * Walks each PR forward through first-parent upstream commits, persisting outcomes and the per-PR
 * cursor in the ledger so a restarted run skips finished checks.
 */
export async function runDriftLane(params: {
  readonly env: DriftEnvironment;
  readonly ledger: NightwatchLedgerStore;
  readonly upstreamRef: string;
  readonly subjects: readonly DriftSubject[];
  /** Called after each outcome is durably recorded. */
  readonly onRecorded?: (record: DriftOutcomeRecord) => void;
  /** Stop after this many upstream steps (each step finishes every PR before the next begins). */
  readonly maxSteps?: number;
}): Promise<DriftRunSummary> {
  const stepper = new DriftStepper({
    env: params.env,
    ledger: params.ledger,
    upstreamRef: params.upstreamRef,
    onRecorded: params.onRecorded,
  });
  stepper.addSubjects(params.subjects);
  const allSteps = stepper.pendingSteps();
  const steps =
    params.maxSteps === undefined ? allSteps : allSteps.slice(0, Math.max(0, Math.floor(params.maxSteps)));
  const outcomes: DriftOutcomeRecord[] = [];
  let checked = 0;
  let skipped = 0;
  for (const commit of steps) {
    const res = await stepper.runStep(commit);
    checked += res.checked;
    skipped += res.skippedAlreadyRecorded;
    outcomes.push(...res.outcomes);
  }
  return { checked, skippedAlreadyRecorded: skipped, outcomes, stepsProcessed: steps.length };
}

/**
 * Incremental form of the drift lane: PRs can be added at any time, the upstream ref can move, and one
 * upstream step (every PR for one commit) runs per call. The shift loop and the drift command share it.
 */
export class DriftStepper {
  private readonly gitDir: string;
  private readonly states: Array<{
    readonly subject: DriftSubject;
    commits: Set<string>;
    carry: CarryContext;
  }> = [];

  constructor(
    private readonly params: {
      readonly env: DriftEnvironment;
      readonly ledger: NightwatchLedgerStore;
      readonly upstreamRef: string;
      readonly onRecorded?: (record: DriftOutcomeRecord) => void;
    },
  ) {
    this.gitDir = path.resolve(params.env.gitDir);
  }

  /** Adds PRs not yet tracked (same PR id and head are ignored). Returns how many were new. */
  addSubjects(subjects: readonly DriftSubject[]): number {
    let added = 0;
    for (const subject of subjects) {
      if (this.states.some((s) => s.subject.prId === subject.prId && s.subject.headCommit === subject.headCommit)) {
        continue;
      }
      const { ledger } = this.params;
      const cursor = ledger.getDriftCursor(subject.prId, subject.headCommit);
      const prev = cursor ? ledger.getDriftOutcome(subject.prId, subject.headCommit, cursor.lastCommit) : null;
      const carry: CarryContext = prev
        ? {
            lastChecked: prev.upstreamCommit,
            lastOutcome: prev.outcome === 'carried_forward' ? prev.carriedFromOutcome : prev.outcome,
            lastExecutedCommit:
              prev.outcome === 'carried_forward' ? (prev.carriedFromCommit ?? prev.upstreamCommit) : prev.upstreamCommit,
            lastInconclusiveKind: prev.inconclusiveKind ?? null,
          }
        : { lastChecked: subject.baseCommit, lastOutcome: null, lastExecutedCommit: subject.baseCommit };
      const commits = listUpstreamCommits({
        gitDir: this.gitDir,
        ref: this.params.upstreamRef,
        cursor: cursor?.lastCommit ?? subject.baseCommit,
      });
      this.states.push({ subject, commits: new Set(commits), carry });
      added += 1;
    }
    return added;
  }

  get subjectCount(): number {
    return this.states.length;
  }

  /** Picks up commits that arrived on the upstream ref since the last call. Returns the new ones. */
  refreshUpstream(): string[] {
    const before = new Set(this.pendingSteps());
    for (const state of this.states) {
      for (const c of listUpstreamCommits({
        gitDir: this.gitDir,
        ref: this.params.upstreamRef,
        cursor: state.carry.lastChecked,
      })) {
        state.commits.add(c);
      }
    }
    return this.pendingSteps().filter((c) => !before.has(c));
  }

  /** Upstream commits still to process, oldest first (every PR finishes one step before the next begins). */
  pendingSteps(): string[] {
    if (this.states.length === 0) return [];
    const chain = lines(gitOk(this.gitDir, ['rev-list', '--first-parent', '--reverse', this.params.upstreamRef]));
    const rank = new Map(chain.map((c, i) => [c, i] as const));
    return [...new Set(this.states.flatMap((s) => [...s.commits]))].sort(
      (a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0),
    );
  }

  async runStep(commit: string, registry = this.params.env.processRegistry): Promise<{
    checked: number;
    skippedAlreadyRecorded: number;
    outcomes: DriftOutcomeRecord[];
  }> {
    const outcomes: DriftOutcomeRecord[] = [];
    let checked = 0;
    let skipped = 0;
    const { ledger } = this.params;
    for (const state of this.states) {
      if (!state.commits.has(commit)) continue;
      const { subject } = state;
      const existing = ledger.getDriftOutcome(subject.prId, subject.headCommit, commit);
      let rec: DriftOutcomeRecord;
      if (existing) {
        skipped += 1;
        rec = existing;
      } else {
        const fresh = await checkDrift({
          env: { ...this.params.env, processRegistry: registry },
          subject,
          upstreamCommit: commit,
          carry: state.carry,
        });
        registry?.throwIfAborted();
        rec = ledger.recordDriftOutcome(fresh).record;
        checked += 1;
        outcomes.push(rec);
        this.params.onRecorded?.(rec);
      }
      state.commits.delete(commit);
      state.carry = {
        lastChecked: rec.upstreamCommit,
        lastOutcome: rec.outcome === 'carried_forward' ? rec.carriedFromOutcome : rec.outcome,
        lastExecutedCommit:
          rec.outcome === 'carried_forward' ? (rec.carriedFromCommit ?? rec.upstreamCommit) : rec.upstreamCommit,
        lastInconclusiveKind: rec.inconclusiveKind ?? null,
      };
    }
    return { checked, skippedAlreadyRecorded: skipped, outcomes };
  }
}
