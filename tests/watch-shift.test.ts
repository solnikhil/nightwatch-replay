import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { gitFetch, type DriftFetchFn } from '../src/drift-command.js';
import { resolveExecutable } from '../src/executable-resolver.js';
import { sha256File, sha256String } from '../src/isolation.js';
import { NightwatchLedgerStore } from '../src/ledger-store.js';
import { buildMorningDrift } from '../src/morning-drift.js';
import { computeReceiptDigest } from '../src/receipt.js';
import { redactForExport } from '../src/runs-export.js';
import { runOvernightShift, type ShiftConfig } from '../src/shift-runner.js';
import type { CommitBoundReceipt, DriftOutcomeRecord, FrozenEvidenceBundle, SonarFullRankingReport } from '../src/types.js';
import {
  ShiftExtras,
  applyFlakyRound,
  emptyWatchState,
  pickFlakyTarget,
  readWatchState,
  summarizeFlakyCount,
} from '../src/watch-shift.js';

const tmpRoots: string[] = [];
function tmp(prefix: string): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpRoots.push(d);
  return d;
}
afterAll(() => {
  for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    resolveExecutable('git'),
    ['-c', 'user.name=T', '-c', 'user.email=t@local.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', windowsHide: true },
  ).trim();
}

const FINDING_ID = 'watch_finding';
const BASE_TARGET = ['export function add(a, b) {', '  return a - b;', '}', '// pad', ''].join('\n');
const FIXED_TARGET = BASE_TARGET.replace('return a - b;', 'return a + b;');
const REPRO = `
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const wt = process.env.NIGHTWATCH_TARGET_WORKTREE;
let results = [];
try {
  const mod = await import(pathToFileURL(path.join(wt, 'src/target.mjs')).href);
  if (mod.add(2, 2) !== 4) throw new Error('add(2,2) expected 4');
  results.push({ name: 'add', kind: 'defect', passed: true });
} catch (e) {
  results.push({ name: 'add', kind: 'defect', passed: false, error: e.message });
}
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ findingId: '${FINDING_ID}', total: results.length, passed: results.length - failed, failed, results }));
process.exit(failed ? 1 : 0);
`;

function makeBundle(tag: string): FrozenEvidenceBundle {
  const dir = path.join(tmp('watch-evidence-'), 'evidence');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'repro.test.mjs'), REPRO);
  fs.writeFileSync(
    path.join(dir, 'finding.json'),
    JSON.stringify({ file: 'src/target.mjs', evidenceSnippet: 'export function add(a, b) {' }),
  );
  const files = ['repro.test.mjs', 'finding.json'].map((relativePath) => ({
    relativePath,
    sha256: sha256File(path.join(dir, relativePath)),
    bytes: fs.statSync(path.join(dir, relativePath)).size,
  }));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(files));
  return {
    bundleId: `ev_${tag}_${crypto.randomBytes(3).toString('hex')}`,
    runId: `run_${tag}`,
    findingId: FINDING_ID,
    evidenceKind: 'behavioral_replay',
    repoRoot: dir,
    baseCommit: 'unused',
    evidenceDir: dir,
    reproTestPath: path.join(dir, 'repro.test.mjs'),
    findingJsonPath: path.join(dir, 'finding.json'),
    manifestPath: path.join(dir, 'manifest.json'),
    evidenceSha256: sha256String(JSON.stringify(files)),
    files,
    frozenAt: new Date().toISOString(),
  };
}

function makeReceipt(bundle: FrozenEvidenceBundle, base: string, head: string, key: string): CommitBoundReceipt {
  const unsigned = {
    receiptId: `receipt_${bundle.runId}`,
    schemaVersion: 1,
    verifierVersion: 'test',
    evidenceKind: bundle.evidenceKind,
    runId: bundle.runId,
    omegaRunId: 'omega',
    omegaProofReceiptId: 'omega-proof',
    findingId: bundle.findingId,
    findingFingerprint: `fp_${bundle.runId}`,
    repoRoot: 'unused',
    baseCommit: base,
    headCommit: head,
    evidenceBundleId: bundle.bundleId,
    evidenceSha256: bundle.evidenceSha256,
    patchSha256: 'patch',
    protectedTestsDigest: 'digest',
    protectedTestsPreserved: true,
    additiveTestFiles: [],
    differentialVerdict: 'fixed',
    baseReproducedDefect: true,
    headFixedDefect: true,
    headPublicTestsPassed: true,
    sonarGate: { status: 'passed', commitBound: true },
    prState: 'draft',
    prIdempotencyKey: key,
    spendSummary: { maxBudgetUsd: 1, totalReservedUsd: 0, totalSettledUsd: 0, attemptsUsed: 1, maxAttempts: 1 },
    issuedAt: new Date().toISOString(),
  } as unknown as Omit<CommitBoundReceipt, 'receiptDigest'>;
  return { ...unsigned, receiptDigest: computeReceiptDigest(unsigned) };
}

/** Writes receipt-bearing PRs (real ledger rows, real evidence files) into `dir`. */
function writePrs(dir: string, base: string, specs: readonly { prNumber: number; head: string }[]): void {
  const ledger = new NightwatchLedgerStore(path.join(dir, 'nightwatch-ledger.sqlite'));
  for (const s of specs) {
    const bundle = makeBundle(`pr${s.prNumber}`);
    const key = `key_${bundle.runId}`;
    ledger.saveEvidenceBundle(bundle);
    ledger.saveReceipt(makeReceipt(bundle, base, s.head, key));
    ledger.stagePrCandidateIdempotent({
      idempotencyKey: key,
      runId: bundle.runId,
      findingId: FINDING_ID,
      baseCommit: base,
      headCommit: s.head,
      branchName: `nightwatch/${bundle.runId}`,
      prState: 'draft',
      sonarStatus: 'passed',
      title: 'fix',
      bodyMarkdown: 'body',
      publishMode: 'github_draft_pr',
      prNumber: s.prNumber,
      prUrl: `https://example.invalid/pull/${s.prNumber}`,
      repoFullName: 'owner/name',
    });
  }
  ledger.close();
}

interface Upstream {
  readonly work: string;
  readonly gitDir: string;
  readonly base: string;
  readonly head1: string;
  readonly head3: string;
  readonly u1: string;
  readonly sourceState: string;
  /** Adds an upstream commit that touches only `file`. */
  advance(file: string, content: string): string;
}

function makeUpstream(): Upstream {
  const root = tmp('watch-upstream-');
  const work = path.join(root, 'work');
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  const gitDir = path.join(root, 'upstream.git');
  git(work, 'init', '-q', '-b', 'main', '--separate-git-dir', gitDir);
  fs.writeFileSync(path.join(work, 'src', 'target.mjs'), BASE_TARGET);
  fs.writeFileSync(path.join(work, 'other.txt'), 'one\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'base');
  const base = git(work, 'rev-parse', 'HEAD');
  const branch = (name: string, file: string, content: string): string => {
    git(work, 'checkout', '-q', '-b', name, base);
    fs.writeFileSync(path.join(work, file), content);
    git(work, 'commit', '-q', '-am', name);
    const head = git(work, 'rev-parse', 'HEAD');
    git(work, 'checkout', '-q', 'main');
    return head;
  };
  const head1 = branch('pr-fix', 'src/target.mjs', FIXED_TARGET);
  const head3 = branch('pr-other', 'other.txt', 'two\n');
  const advance = (file: string, content: string): string => {
    fs.writeFileSync(path.join(work, file), content);
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', `upstream ${file}`);
    return git(work, 'rev-parse', 'HEAD');
  };
  // Backlog: one upstream commit that conflicts with PR 13 and does not touch PR 11's files.
  const u1 = advance('other.txt', 'three\n');
  const sourceState = tmp('watch-source-');
  writePrs(sourceState, base, [
    { prNumber: 11, head: head1 },
    { prNumber: 13, head: head3 },
  ]);
  fs.cpSync(gitDir, path.join(sourceState, 'mirror.git'), { recursive: true });
  return { work, gitDir, base, head1, head3, u1, sourceState, advance };
}

/** A fake clock: the only things that move it are the injected sleep, fetch and trial runner. */
function makeClock(startIso = '2026-12-22T00:00:00.000Z') {
  const clock = { t: Date.parse(startIso), start: Date.parse(startIso), sleeps: 0 };
  const sleepImpl = (async (ms: number, opts?: { onTick?: () => void; checkStop?: () => boolean }) => {
    clock.sleeps += 1;
    clock.t += ms;
    opts?.onTick?.();
    return { completed: true, interruptedBy: 'none' };
  }) as unknown as NonNullable<ShiftConfig['sleepImpl']>;
  return { clock, sleepImpl };
}

function emptyScout(): SonarFullRankingReport {
  return {
    hostUrl: 'https://sonarcloud.io',
    projectKey: 'solnikhil_umami',
    branch: 'master',
    analyzedBranchSha: '71b7be542490e6b7b342e4cf6873af592fbc1833',
    fetchedAt: '2026-12-21T20:00:00.000Z',
    totalOpenIssues: 0,
    replayableIssuesCount: 0,
    skippedIssuesCount: 0,
    skipReasonBreakdown: {},
    rejected: { securityOrHotspot: 0, sensitiveFile: 0, nonSourceOrScript: 0, unsupportedRule: 0, missingPublicTest: 0 },
    eligibleCandidates: [],
    selectedCandidate: null,
    rankedIssues: [],
  };
}

/** A real git checkout with one suite file, so flaky rounds have a commit and a file to point at. */
function makeShiftRepo(): string {
  const repo = tmp('watch-repo-');
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'tests', 'flaky.test.ts'), '// suite\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

function readShiftLog(stateDir: string): Array<Record<string, unknown>> {
  const p = path.join(stateDir, 'shift.log');
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const HOUR = 3_600_000;

function shiftConfig(over: Partial<ShiftConfig> & { repoRoot: string; stateDir: string }): ShiftConfig {
  return {
    duration: '1h',
    budgetUsd: 3,
    perSessionCapUsd: 0.35,
    installSignalHandlers: false,
    heartbeatIntervalMs: 60_000,
    lanes: ['sonar_public_test'],
    scoutLoader: async () => emptyScout(),
    ...over,
  };
}

describe('watch counts (pure)', () => {
  it('counts a round once, never mixes commit or timezone, and recomputes the interval', () => {
    let s = emptyWatchState('s', 0);
    const round = (id: string, commit: string, tz: string, failures: number) => ({
      id,
      suite: 'a.test.ts',
      commit,
      tz,
      runs: 20,
      failures,
    });
    s = applyFlakyRound(s, round('round-1', 'c1', 'UTC', 2));
    const again = applyFlakyRound(s, round('round-1', 'c1', 'UTC', 2));
    expect(again).toBe(s);
    s = applyFlakyRound(s, round('round-2', 'c1', 'UTC', 0));
    s = applyFlakyRound(s, round('round-3', 'c2', 'UTC', 5));
    s = applyFlakyRound(s, round('round-4', 'c1', 'Asia/Tokyo', 20));
    const keys = Object.keys(s.flaky);
    expect(keys).toHaveLength(3);
    const utc = summarizeFlakyCount(s.flaky['a.test.ts|c1|UTC']);
    expect(utc).toMatchObject({ runs: 40, failures: 2, rounds: 2 });
    const one = summarizeFlakyCount({ ...utc, runs: 20, failures: 2, rounds: 1 });
    // More runs narrow the Wilson interval for the same failure rate.
    expect(utc.wilsonCi95[1] - utc.wilsonCi95[0]).toBeLessThan(one.wilsonCi95[1] - one.wilsonCi95[0]);
    expect(s.flaky['a.test.ts|c2|UTC'].runs).toBe(20);
    expect(s.flaky['a.test.ts|c1|Asia/Tokyo']).toMatchObject({ runs: 20, failures: 20 });
    expect(s.nextRound).toBe(5);
  });

  it('rotates over suite and timezone by fewest runs at the current commit', () => {
    let s = emptyWatchState('s', 0);
    const suites = ['a.test.ts', 'b.test.ts'];
    const tzs = ['UTC', 'Asia/Tokyo'];
    const order: string[] = [];
    for (let i = 0; i < 4; i++) {
      const t = pickFlakyTarget({ state: s, suites, tzs, commit: 'c1' })!;
      order.push(`${t.suite}@${t.tz}`);
      s = applyFlakyRound(s, { id: `r${i}`, suite: t.suite, commit: 'c1', tz: t.tz, runs: 5, failures: 0 });
    }
    expect(new Set(order).size).toBe(4);
    // A new commit starts a separate tally.
    expect(pickFlakyTarget({ state: s, suites, tzs, commit: 'c2' })).toEqual({ suite: 'a.test.ts', tz: 'UTC' });
  });
});

describe('drift in the shift', () => {
  it('without --watch the shift drains drift steps then ends stopped_queue_exhausted, never sleeping or idling', async () => {
    const up = makeUpstream();
    const repo = makeShiftRepo();
    const stateDir = tmp('watch-state-nowatch-');
    const { clock, sleepImpl } = makeClock();
    const fetches: string[] = [];
    const fetch: DriftFetchFn = (p) => {
      fetches.push(p.refspecs.join(','));
      clock.t += 2000;
      gitFetch(p);
    };
    const res = await runOvernightShift(
      shiftConfig({
        repoRoot: repo,
        stateDir,
        nowFn: () => clock.t,
        sleepImpl,
        driftReceiptDirs: [up.sourceState],
        driftUpstreamUrl: up.gitDir,
        driftUpstreamRef: 'main',
        driftFetch: fetch,
      }),
    );
    expect(res.shift.status).toBe('stopped_queue_exhausted');
    expect(clock.sleeps).toBe(0);
    expect(res.timeAccounting.idleMs).toBe(0);
    expect(res.timeAccounting.driftMs).toBeGreaterThanOrEqual(2000);
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'), { readOnly: true });
    const outcomes = ledger.listDriftOutcomes();
    ledger.close();
    expect(outcomes.map((o) => `${o.prId}:${o.outcome}`).sort()).toEqual([
      'owner/name#11:carried_forward',
      'owner/name#13:conflict',
    ]);
    const log = readShiftLog(stateDir);
    expect(log.filter((e) => e.event === 'drift_step')).toMatchObject([{ upstreamCommit: up.u1, source: 'backlog' }]);
    // Drift is reported first in the Morning Report because PR 13 needs a human.
    const html = fs.readFileSync(res.morningReportHtmlPath, 'utf8');
    const driftAt = html.indexOf('Upstream Drift');
    expect(driftAt).toBeGreaterThan(0);
    expect(driftAt).toBeLessThan(html.indexOf('Decision Queue ('));
    expect(html).toContain('owner/name#13');
    expect(html).toContain(up.u1.slice(0, 10));
    expect(html).toContain('1 backlog');
    expect(html).toContain('Idle waiting (not work)');
    expect(html).toContain('0 arrived');
  });

  it('a shift with no drift flags and no --watch behaves as before: no upstream work, no idle', async () => {
    const repo = makeShiftRepo();
    const stateDir = tmp('watch-state-plain-');
    const { clock, sleepImpl } = makeClock();
    const res = await runOvernightShift(shiftConfig({ repoRoot: repo, stateDir, nowFn: () => clock.t, sleepImpl }));
    expect(res.shift.status).toBe('stopped_queue_exhausted');
    expect(clock.sleeps).toBe(0);
    expect(res.timeAccounting).toEqual({ repairMs: 0, driftMs: 0, flakyMs: 0, idleMs: 0 });
    const events = readShiftLog(stateDir).map((e) => e.event);
    expect(events).not.toContain('watch_idle');
    expect(events).not.toContain('upstream_fetched');
    expect(fs.readFileSync(res.morningReportHtmlPath, 'utf8')).not.toContain('Upstream Drift');
  });

  it('a PR opened during the shift joins the drift lane', () => {
    const up = makeUpstream();
    const stateDir = tmp('watch-state-join-');
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    fs.cpSync(up.gitDir, path.join(stateDir, 'mirror.git'), { recursive: true });
    const { clock } = makeClock();
    const logs: Array<Record<string, unknown>> = [];
    const emptyReceipts = tmp('watch-noreceipts-');
    const extras = new ShiftExtras({
      stateDir,
      repoRoot: stateDir,
      shiftId: 'join',
      ledger,
      now: () => clock.t,
      deadlineMs: clock.t + HOUR,
      log: (e) => logs.push(e),
      receiptDirs: [emptyReceipts],
      upstreamUrl: up.gitDir,
      upstreamRef: 'main',
      fetch: gitFetch,
      currentCommit: () => 'x',
      shouldStop: () => false,
    });
    return extras.initDrift().then(async () => {
      expect(extras.driftPending()).toBe(false);
      // The shift's own pipeline publishes a PR.
      ledger.close();
      writePrs(stateDir, up.base, [{ prNumber: 31, head: up.head1 }]);
      const reopened = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
      const again = new ShiftExtras({
        stateDir,
        repoRoot: stateDir,
        shiftId: 'join',
        ledger: reopened,
        now: () => clock.t,
        deadlineMs: clock.t + HOUR,
        log: (e) => logs.push(e),
        receiptDirs: [emptyReceipts],
        upstreamUrl: up.gitDir,
        upstreamRef: 'main',
        fetch: gitFetch,
        currentCommit: () => 'x',
        shouldStop: () => false,
      });
      await again.initDrift();
      expect(again.driftPending()).toBe(true);
      await again.driftStep();
      expect(reopened.listDriftOutcomes().map((o) => `${o.prId}:${o.outcome}`)).toEqual(['owner/name#31:carried_forward']);
      reopened.close();
    });
  });
});

describe('watch mode', () => {
  function watchRun(params: {
    up: Upstream;
    repo: string;
    stateDir: string;
    clock: ReturnType<typeof makeClock>;
    fetch: DriftFetchFn;
    suites: string[];
    trialMs: number;
    trialRunner?: ShiftConfig['watchTrialRunner'];
    shiftId?: string;
    runsDir?: string;
  }) {
    const { clock, sleepImpl } = params.clock;
    return runOvernightShift(
      shiftConfig({
        repoRoot: params.repo,
        stateDir: params.stateDir,
        shiftId: params.shiftId,
        nowFn: () => clock.t,
        sleepImpl,
        driftReceiptDirs: [params.up.sourceState],
        driftUpstreamUrl: params.up.gitDir,
        driftUpstreamRef: 'main',
        driftFetch: params.fetch,
        watch: true,
        watchIntervalMin: 15,
        watchRoundRuns: 5,
        flakySuites: params.suites,
        lanes: ['sonar_public_test', 'lane_b_flaky_test'],
        runsDir: params.runsDir,
        watchTrialRunner:
          params.trialRunner ??
          (async () => {
            clock.t += params.trialMs;
            return {
              tz: 'UTC',
              shuffleSeed: null,
              passed: true,
              exitCode: 0,
              durationMs: params.trialMs,
              failingTests: [],
              failingAssertions: [],
              errorExcerpt: null,
            };
          }),
      }),
    );
  }

  it('stays until the deadline: fetches every interval, takes a new upstream commit, reruns flaky rounds, idles honestly', async () => {
    const up = makeUpstream();
    const repo = makeShiftRepo();
    const stateDir = tmp('watch-state-run-');
    const runsDir = path.join(tmp('watch-runs-'), 'runs');
    const clk = makeClock();
    let upstreamFetches = 0;
    let u3 = '';
    const fetch: DriftFetchFn = (p) => {
      if (p.refspecs.some((r) => r.includes('refs/nightwatch/upstream'))) {
        upstreamFetches += 1;
        // The second fetch of the shift is the first interval fetch: upstream moved in between.
        if (upstreamFetches === 2) u3 = up.advance('extra.txt', 'new\n');
      }
      clk.clock.t += 2000;
      gitFetch(p);
    };
    const res = await watchRun({ up, repo, stateDir, clock: clk, fetch, suites: ['tests/flaky.test.ts'], trialMs: 60_000, runsDir });

    expect(res.shift.status).toBe('completed');
    expect(res.shift.stopReason).toMatch(/deadline/);
    // Every millisecond of the hour is in exactly one bucket, and waiting is its own bucket.
    const a = res.timeAccounting;
    expect(a.repairMs + a.driftMs + a.flakyMs + a.idleMs).toBeGreaterThanOrEqual(HOUR);
    expect(a.repairMs + a.driftMs + a.flakyMs + a.idleMs).toBeLessThanOrEqual(HOUR + 5 * 60_000 + 30_000);
    expect(a.flakyMs).toBeGreaterThan(0);
    expect(a.driftMs).toBeGreaterThanOrEqual(2000 * upstreamFetches);
    expect(upstreamFetches).toBeGreaterThanOrEqual(4);

    const state = readWatchState(stateDir)!;
    expect(state.drift).toMatchObject({ backlogSteps: 1, arrivedSteps: 1, fetchFailures: 0 });
    const log = readShiftLog(stateDir);
    const steps = log.filter((e) => e.event === 'drift_step');
    expect(steps.map((s) => [s.upstreamCommit, s.source])).toEqual([
      [up.u1, 'backlog'],
      [u3, 'arrived'],
    ]);

    // Flaky rounds: every key is one suite at one commit in one timezone, counts are whole rounds of 5.
    const head = git(repo, 'rev-parse', 'HEAD');
    const counts = Object.values(state.flaky);
    expect(counts.length).toBeGreaterThan(1);
    for (const c of counts) {
      expect(c.commit).toBe(head);
      expect(c.runs).toBe(c.rounds * 5);
    }
    expect(new Set(counts.map((c) => c.tz)).size).toBe(counts.length);
    expect(counts.reduce((n, c) => n + c.runs, 0)).toBe(state.doneRounds.length * 5);
    expect(new Set(state.doneRounds).size).toBe(state.doneRounds.length);

    // Runs export.
    for (const f of ['run-log.txt', 'summary.md', 'morning-report.html', 'morning-report.json']) {
      expect(fs.existsSync(path.join(runsDir, f))).toBe(true);
    }
    expect(res.runsExportPaths).toHaveLength(4);
    const summary = fs.readFileSync(path.join(runsDir, 'summary.md'), 'utf8');
    expect(summary).toContain('Idle waiting');
    for (const f of fs.readdirSync(runsDir)) {
      expect(fs.readFileSync(path.join(runsDir, f), 'utf8').toLowerCase()).not.toContain(os.homedir().toLowerCase());
    }
    const html = fs.readFileSync(res.morningReportHtmlPath, 'utf8');
    expect(html).toContain('1 backlog');
    expect(html).toContain('1 arrived');
    expect(html).toContain('Flaky reruns');
  });

  it('idles with watch_idle heartbeats when there is no drift or flaky work, and the idle time is not work', async () => {
    const up = makeUpstream();
    const repo = makeShiftRepo();
    const stateDir = tmp('watch-state-idle-');
    const clk = makeClock();
    const fetch: DriftFetchFn = (p) => {
      clk.clock.t += 1000;
      gitFetch(p);
    };
    const res = await watchRun({ up, repo, stateDir, clock: clk, fetch, suites: [], trialMs: 0 });
    expect(res.shift.status).toBe('completed');
    const a = res.timeAccounting;
    expect(a.flakyMs).toBe(0);
    expect(a.repairMs).toBe(0);
    expect(a.idleMs).toBeGreaterThan(0.9 * HOUR);
    expect(a.repairMs + a.driftMs + a.flakyMs + a.idleMs).toBeGreaterThanOrEqual(HOUR);
    expect(a.repairMs + a.driftMs + a.flakyMs + a.idleMs).toBeLessThanOrEqual(HOUR + 5 * 60_000 + 30_000);
    const log = readShiftLog(stateDir);
    expect(log.filter((e) => e.event === 'watch_idle').length).toBeGreaterThan(10);
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'), { readOnly: true });
    const phase = ledger.getLatestShiftHeartbeat(res.shift.shiftId);
    ledger.close();
    expect(phase).not.toBeNull();
    const accounting = log.find((e) => e.event === 'time_accounting')!;
    expect(String(accounting.note)).toMatch(/not work/);
    expect(accounting.idleWaitMs).toBe(a.idleMs);
  });

  it('a fetch failure is logged and retried at the next interval; it never ends the shift', async () => {
    const up = makeUpstream();
    const repo = makeShiftRepo();
    const stateDir = tmp('watch-state-fail-');
    const clk = makeClock();
    let n = 0;
    let u3 = '';
    const fetch: DriftFetchFn = (p) => {
      if (p.refspecs.some((r) => r.includes('refs/nightwatch/upstream'))) {
        n += 1;
        if (n === 2) throw new Error('simulated network failure');
        if (n === 3) u3 = up.advance('extra.txt', 'later\n');
      }
      gitFetch(p);
    };
    const res = await watchRun({ up, repo, stateDir, clock: clk, fetch, suites: [], trialMs: 0 });
    expect(res.shift.status).toBe('completed');
    const log = readShiftLog(stateDir);
    const failed = log.filter((e) => e.event === 'upstream_fetch_failed');
    expect(failed).toHaveLength(1);
    expect(String(failed[0].error)).toContain('simulated network failure');
    expect(n).toBeGreaterThanOrEqual(4);
    const steps = log.filter((e) => e.event === 'drift_step').map((s) => s.upstreamCommit);
    expect(steps).toEqual([up.u1, u3]);
    expect(readWatchState(stateDir)!.drift.fetchFailures).toBe(1);
  });

  it('a killed shift resumes with cursors, flaky counts and time accounting intact and counts no round twice', async () => {
    const up = makeUpstream();
    const repo = makeShiftRepo();
    const stateDir = tmp('watch-state-kill-');
    const clk = makeClock();
    const fetch: DriftFetchFn = (p) => {
      clk.clock.t += 2000;
      gitFetch(p);
    };
    const okTrial = async () => {
      clk.clock.t += 60_000;
      return {
        tz: 'UTC',
        shuffleSeed: null,
        passed: true,
        exitCode: 0,
        durationMs: 1,
        failingTests: [],
        failingAssertions: [],
        errorExcerpt: null,
      };
    };
    let trials = 0;
    // The process dies in the middle of the second round (trial 7 of the shift).
    const dying: ShiftConfig['watchTrialRunner'] = async (o) => {
      trials += 1;
      if (trials === 7) throw new Error('process killed');
      return okTrial.call(null, o as never);
    };
    await expect(
      watchRun({ up, repo, stateDir, clock: clk, fetch, suites: ['tests/flaky.test.ts'], trialMs: 0, trialRunner: dying, shiftId: 'kill_shift' }),
    ).rejects.toThrow('process killed');

    const mid = readWatchState(stateDir)!;
    expect(mid.doneRounds).toEqual(['round-1']);
    expect(Object.values(mid.flaky).reduce((n, c) => n + c.runs, 0)).toBe(5);
    expect(mid.accounting.flakyMs).toBe(6 * 60_000); // the six trials that really ran are accounted
    expect(mid.drift.backlogSteps).toBe(1);

    const res = await watchRun({ up, repo, stateDir, clock: clk, fetch, suites: ['tests/flaky.test.ts'], trialMs: 60_000, shiftId: 'kill_shift' });
    expect(res.shift.resumeCount).toBe(1);
    expect(res.shift.status).toBe('completed');
    const end = readWatchState(stateDir)!;
    expect(end.doneRounds[0]).toBe('round-1');
    expect(end.doneRounds).toEqual(end.doneRounds.map((_, i) => `round-${i + 1}`));
    expect(Object.values(end.flaky).reduce((n, c) => n + c.runs, 0)).toBe(end.doneRounds.length * 5);
    expect(end.accounting.flakyMs).toBeGreaterThan(mid.accounting.flakyMs);
    const a = res.timeAccounting;
    expect(a.repairMs + a.driftMs + a.flakyMs + a.idleMs).toBeGreaterThanOrEqual(HOUR);
    expect(a.repairMs + a.driftMs + a.flakyMs + a.idleMs).toBeLessThanOrEqual(HOUR + 5 * 60_000 + 30_000);
    // The backlog step was checked once, before the kill; the resumed shift did not redo it.
    const steps = readShiftLog(stateDir).filter((e) => e.event === 'drift_step');
    expect(steps).toHaveLength(1);
    expect(end.drift.backlogSteps).toBe(1);
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'), { readOnly: true });
    expect(ledger.listDriftOutcomes()).toHaveLength(2);
    ledger.close();
  });
});

describe('lane B time accounting and heartbeats during long steps', () => {
  const SUITE = 'tests/flaky.test.ts';
  const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  function laneBRun(over: Partial<ShiftConfig>, stateDir: string, repo: string, clk: ReturnType<typeof makeClock>) {
    return runOvernightShift(
      shiftConfig({
        repoRoot: repo,
        stateDir,
        nowFn: () => clk.clock.t,
        sleepImpl: clk.sleepImpl,
        lanes: ['lane_b_flaky_test'],
        flakySuites: [SUITE],
        heartbeatIntervalMs: 200,
        flakyDetector: (async (opts: { suiteFile: string; repoRoot: string; baseCommit: string }) => {
          clk.clock.t += 10 * 60_000;
          await sleepReal(700);
          return {
            suiteFile: opts.suiteFile,
            repoRoot: opts.repoRoot,
            baseCommit: opts.baseCommit,
            tz: 'UTC',
            tzVariantsChecked: [],
            runs: 4,
            passedRuns: 4,
            failedRuns: 0,
            flakeRate: 0,
            wilsonCi95: [0, 0.4899],
            classification: 'consistently_passing',
            statisticalRule: 'rule',
            failingTestNames: [],
            failingAssertions: [],
            meanDurationMs: 50,
            minDurationMs: 40,
            maxDurationMs: 60,
            trials: [],
            tzVariantResults: [],
            detectedAt: new Date().toISOString(),
          };
        }) as never,
        flakyDiagnoser: (async ({ detection }: { detection: { suiteFile: string } }) => ({
          suiteFile: detection.suiteFile,
          classification: 'consistently_passing',
          rootCauseLocation: 'unknown',
          repairEligible: false,
          targetSourceFiles: [],
          failingAssertions: [],
          sharedStateSignals: [],
          timerSignals: [],
          orderDependenceChecked: true,
          orderDependenceObserved: false,
          orderDependenceDetail: '0/2 failed',
          environmentDependenceDetail: 'passed',
          summary: 'Passed 4/4.',
          recommendedAction: 'no_action',
          diagnosedAt: new Date().toISOString(),
        })) as never,
        ...over,
      }),
    );
  }

  it('counts Lane B detection reruns as flaky time, never repair time', async () => {
    const repo = makeShiftRepo();
    const stateDir = tmp('laneb-state-');
    const res = await laneBRun({}, stateDir, repo, makeClock());
    expect(res.timeAccounting.repairMs).toBe(0);
    expect(res.timeAccounting.flakyMs).toBeGreaterThanOrEqual(10 * 60_000);
  });

  it('emits heartbeats naming the suite while Lane B detection runs', async () => {
    const repo = makeShiftRepo();
    const stateDir = tmp('laneb-hb-state-');
    const res = await laneBRun({}, stateDir, repo, makeClock());
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'), { readOnly: true });
    const hbs = ledger.listShiftHeartbeats(res.shift.shiftId, 1000);
    ledger.close();
    expect(hbs.filter((h) => (h.detail ?? '').includes(`Lane B scanning flaky suite ${SUITE}`)).length).toBeGreaterThanOrEqual(3);
  });

  it('emits heartbeats naming the round while a watch flaky round runs, and stops them afterwards', async () => {
    const repo = makeShiftRepo();
    const stateDir = tmp('flaky-hb-state-');
    const clk = makeClock();
    const res = await laneBRun(
      {
        flakySuites: [SUITE],
        lanes: ['sonar_public_test', 'lane_b_flaky_test'],
        watch: true,
        watchRoundRuns: 1,
        duration: '30m',
        watchTrialRunner: async () => {
          clk.clock.t += 20 * 60_000;
          await sleepReal(700);
          return {
            tz: 'UTC',
            shuffleSeed: null,
            passed: true,
            exitCode: 0,
            durationMs: 1,
            failingTests: [],
            failingAssertions: [],
            errorExcerpt: null,
          };
        },
      },
      stateDir,
      repo,
      clk,
    );
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'), { readOnly: true });
    const hbs = ledger.listShiftHeartbeats(res.shift.shiftId, 5000);
    ledger.close();
    expect(hbs.filter((h) => (h.detail ?? '').includes('flaky rerun round') && (h.detail ?? '').includes(SUITE)).length).toBeGreaterThanOrEqual(3);
  });
});

describe('morning report drift section and export redaction', () => {
  const rec = (over: Partial<DriftOutcomeRecord>): DriftOutcomeRecord => ({
    prId: 'owner/name#1',
    prHead: 'h'.repeat(40),
    baseCommit: 'b'.repeat(40),
    upstreamCommit: 'u'.repeat(40),
    outcome: 'carried_forward',
    evidenceKind: 'behavioral_replay',
    executed: false,
    claimsBehavioralReplay: false,
    reason: null,
    conflictFiles: [],
    carriedFromCommit: 'b'.repeat(40),
    carriedFromOutcome: null,
    detail: {},
    checkedAt: '2026-12-22T00:00:00.000Z',
    ...over,
  });

  it('puts PRs that need a human first, then still valid, then the rest as one line', () => {
    const records = [
      rec({ prId: 'o/n#1', outcome: 'still_valid', executed: true, carriedFromCommit: null, upstreamCommit: 'a'.repeat(40) }),
      rec({ prId: 'o/n#2', outcome: 'broken', executed: true, carriedFromCommit: null, upstreamCommit: 'c'.repeat(40), reason: 'fails on merge' }),
      rec({ prId: 'o/n#3', outcome: 'conflict', upstreamCommit: 'd'.repeat(40), conflictFiles: ['x.ts'], carriedFromCommit: null }),
      rec({ prId: 'o/n#4', outcome: 'obsolete', executed: true, upstreamCommit: 'e'.repeat(40), carriedFromCommit: null }),
      rec({ prId: 'o/n#5' }),
      rec({ prId: 'o/n#6' }),
    ];
    const d = buildMorningDrift(records, { backlogSteps: 3, arrivedSteps: 2 })!;
    expect(d.needsHuman.map((e) => e.prId).sort()).toEqual(['o/n#2', 'o/n#3', 'o/n#4']);
    expect(d.needsHuman.find((e) => e.prId === 'o/n#2')!.causedByUpstreamCommit).toBe('c'.repeat(40));
    expect(d.stillValid.map((e) => e.prId)).toEqual(['o/n#1']);
    expect(d.unchanged.count).toBe(2);
    expect(d.unchanged.line).toMatch(/^2 PR\(s\) unchanged/);
    expect(d).toMatchObject({ backlogSteps: 3, arrivedSteps: 2 });
    expect(buildMorningDrift([], { backlogSteps: 0, arrivedSteps: 0 })).toBeNull();
  });

  it('redacts absolute home paths and secret patterns from exported text', () => {
    const home = os.homedir();
    const secret = `ghp_${'A'.repeat(30)}`;
    const text = [
      `path ${home}${path.sep}proj${path.sep}file.ts`,
      `fwd ${home.replaceAll('\\', '/')}/proj/file.ts`,
      'other C:\\Users\\someone\\secret\\x.ts and /home/bob/x and /Users/amy/y',
      `token ${secret}`,
    ].join('\n');
    const out = redactForExport(text);
    expect(out.toLowerCase()).not.toContain(home.toLowerCase());
    expect(out.toLowerCase()).not.toContain(home.replaceAll('\\', '/').toLowerCase());
    expect(out).not.toContain('someone');
    expect(out).not.toContain('/home/bob');
    expect(out).not.toContain('/Users/amy');
    expect(out).not.toContain(secret);
    expect(out).toContain('~');
  });
});
