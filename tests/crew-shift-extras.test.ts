import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readRunLogEvents } from '../src/crew/runlog.js';
import type { CrewToolsDeps } from '../src/crew/tools/index.js';
import { runCrewShift, type CrewShiftOptions } from '../src/crew/tools/shift.js';
import { resolveExecutable } from '../src/executable-resolver.js';
import { sha256File, sha256String } from '../src/isolation.js';
import { DEFAULT_FLAKY_TZ_VARIANTS } from '../src/lane-b-flaky-test.js';
import { NightwatchLedgerStore } from '../src/ledger-store.js';
import { computeReceiptDigest } from '../src/receipt.js';
import type { CommitBoundReceipt, FrozenEvidenceBundle, SonarFullRankingReport } from '../src/types.js';
import { flakyKey, readWatchState } from '../src/watch-shift.js';

let scratch: string;
beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nw-crew-shift-extras-')));
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(scratch, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(scratch, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(resolveExecutable('git'), [
    '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
}

function initRepo(name: string): string {
  const repo = path.join(scratch, name);
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  return repo;
}

function commit(repo: string, message: string): string {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', message);
  return git(repo, 'rev-parse', 'HEAD');
}

const emptyRanking: SonarFullRankingReport = {
  hostUrl: 'https://sonar.invalid', projectKey: 'test', branch: 'main', analyzedBranchSha: null,
  fetchedAt: '2026-12-22T00:00:00Z', totalOpenIssues: 0, replayableIssuesCount: 0, skippedIssuesCount: 0,
  skipReasonBreakdown: {}, rejected: {
    securityOrHotspot: 0, sensitiveFile: 0, nonSourceOrScript: 0, unsupportedRule: 0, missingPublicTest: 0,
  },
  eligibleCandidates: [], selectedCandidate: null, rankedIssues: [],
};

async function runShift(
  options: Pick<CrewShiftOptions, 'repoRoot' | 'stateDir'> & Partial<CrewShiftOptions>,
  deps: CrewToolsDeps = {},
) {
  const forbidden = vi.fn((): never => { throw new Error('Crew fixture must not call services or start repair'); });
  const result = await runCrewShift({
    ...options,
    shiftId: options.shiftId ?? 'crew-extras', duration: '18s', budgetUsd: 1,
    publishMode: 'local', lanes: options.lanes ?? ['sonar_public_test'], fetchImpl: forbidden,
  }, {
    scoutLoader: async () => emptyRanking, ghRunner: forbidden, gitRunner: forbidden,
    prepare: forbidden, repair: forbidden, replay: forbidden, ...deps,
  });
  expect(forbidden).not.toHaveBeenCalled();
  expect(result.error).toBeUndefined();
  const watcherEvents = readRunLogEvents(path.join(options.stateDir, 'runs', `${options.shiftId ?? 'crew-extras'}.jsonl`)).events
    .filter((event) => event.role === 'watcher');
  return {
    result,
    state: readWatchState(options.stateDir),
    details: (name: string) => watcherEvents.filter((event) => event.event === name).map((event) => JSON.parse(event.detail)),
  };
}

function seedReceipt(receiptDir: string, upstream: string, base: string, head: string): void {
  const evidenceDir = path.join(receiptDir, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });
  const reproTestPath = path.join(evidenceDir, 'repro.test.mjs');
  const findingJsonPath = path.join(evidenceDir, 'finding.json');
  const manifestPath = path.join(evidenceDir, 'manifest.json');
  fs.writeFileSync(reproTestPath, "throw new Error('Carry and conflict checks must not execute evidence');\n");
  fs.writeFileSync(findingJsonPath, '{}');
  const files = [reproTestPath, findingJsonPath].map((file) => ({
    relativePath: path.basename(file), sha256: sha256File(file), bytes: fs.statSync(file).size,
  }));
  fs.writeFileSync(manifestPath, JSON.stringify(files));
  const issuedAt = new Date().toISOString();
  const bundle: FrozenEvidenceBundle = {
    bundleId: 'drift-bundle', runId: 'earlier-shift', findingId: 'fixture-finding', evidenceKind: 'behavioral_replay',
    repoRoot: upstream, baseCommit: base, evidenceDir, reproTestPath, findingJsonPath, manifestPath, files,
    evidenceSha256: sha256String(JSON.stringify(files)), frozenAt: issuedAt,
  };
  const receipt: Omit<CommitBoundReceipt, 'receiptDigest'> = {
    receiptId: 'drift-receipt', schemaVersion: 1, verifierVersion: 'test', evidenceKind: bundle.evidenceKind,
    runId: bundle.runId, omegaRunId: 'fixture-omega', omegaProofReceiptId: 'fixture-proof',
    findingId: bundle.findingId, findingFingerprint: 'fixture-fingerprint', repoRoot: upstream,
    baseCommit: base, headCommit: head, evidenceBundleId: bundle.bundleId, evidenceSha256: bundle.evidenceSha256,
    patchSha256: sha256String(git(upstream, 'diff', base, head)), protectedTestsDigest: sha256String('[]'),
    protectedTestsPreserved: true, additiveTestFiles: [], differentialVerdict: 'fixed', baseReproducedDefect: true,
    headFixedDefect: true, headPublicTestsPassed: false, headPublicTestsOutcome: 'not_run',
    sonarGate: {
      status: 'unavailable', graphAvailable: false, commitBound: false, expectedHeadCommit: head,
      analyzedCommitSha: null, hostUrl: null, projectKey: null, pullRequestKey: null, qualityGateStatus: null,
      reason: 'Offline fixture', recommendedPrState: 'draft', checkedAt: issuedAt,
    },
    prState: 'draft', prIdempotencyKey: 'fixture-pr', issuedAt,
    spendSummary: { maxBudgetUsd: 1, totalReservedUsd: 0, totalSettledUsd: 0, attemptsUsed: 0, maxAttempts: 1 },
  };
  const ledger = new NightwatchLedgerStore(path.join(receiptDir, 'nightwatch-ledger.sqlite'));
  try {
    ledger.saveEvidenceBundle(bundle);
    ledger.saveReceipt({ ...receipt, receiptDigest: computeReceiptDigest(receipt) });
    ledger.stagePrCandidateIdempotent({
      idempotencyKey: receipt.prIdempotencyKey, runId: bundle.runId, findingId: bundle.findingId,
      baseCommit: base, headCommit: head, branchName: 'candidate', prState: 'draft', sonarStatus: 'unavailable',
      title: 'Fixture PR', bodyMarkdown: 'Stored fixture; nothing is published', publishMode: 'github_draft_pr',
      prNumber: 7, prUrl: 'https://example.invalid/pull/7', repoFullName: 'fixture/repo',
    });
  } finally {
    ledger.close();
  }
}

it('drains real local upstream drift steps through runCrewShift without watch mode', async () => {
  const upstream = initRepo('upstream');
  const repoRoot = path.join(scratch, 'checkout');
  const stateDir = path.join(scratch, 'state');
  const receiptDir = path.join(scratch, 'receipts');
  fs.writeFileSync(path.join(upstream, 'target.mjs'), 'export const value = 0;\n');
  const base = commit(upstream, 'base');
  git(scratch, 'clone', '--quiet', '--no-local', upstream, repoRoot);
  git(upstream, 'checkout', '-qb', 'candidate');
  fs.writeFileSync(path.join(upstream, 'target.mjs'), 'export const value = 1;\n');
  const head = commit(upstream, 'candidate fix');
  seedReceipt(receiptDir, upstream, base, head);
  git(scratch, 'clone', '--quiet', '--bare', '--no-local', upstream, path.join(receiptDir, 'mirror.git'));
  git(upstream, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(upstream, 'notes.txt'), 'Independent upstream edit\n');
  const carry = commit(upstream, 'unrelated upstream edit');
  fs.writeFileSync(path.join(upstream, 'target.mjs'), 'export const value = 2;\n');
  const conflict = commit(upstream, 'conflicting upstream edit');

  const { result, state, details } = await runShift({
    repoRoot, stateDir, driftReceiptDirs: [receiptDir], driftUpstreamUrl: upstream, driftUpstreamRef: 'main',
  });
  expect(result.reason).toBe('idle_done');
  expect(state?.drift).toMatchObject({
    initialUpstreamHead: conflict, backlogSteps: 2, arrivedSteps: 0, fetches: 1, fetchFailures: 0,
  });
  expect(details('drift_step')).toMatchObject([
    { upstreamCommit: carry, source: 'backlog', checked: 1 },
    { upstreamCommit: conflict, source: 'backlog', checked: 1 },
  ]);
  const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'), { readOnly: true });
  try {
    expect(ledger.listDriftOutcomes()).toMatchObject([
      { prId: 'fixture/repo#7', prHead: head, upstreamCommit: carry, outcome: 'carried_forward', executed: false },
      { prId: 'fixture/repo#7', prHead: head, upstreamCommit: conflict, outcome: 'conflict', executed: false, conflictFiles: ['target.mjs'] },
    ]);
  } finally {
    ledger.close();
  }
  expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
}, 25_000);

it('runs a real local suite in bounded pieces and stops at the quota without --watch', async () => {
  const repoRoot = initRepo('checkout');
  const stateDir = path.join(scratch, 'state');
  const trials = path.join(scratch, 'trial-timezones');
  const suite = 'timezone.test.mjs';
  const [secondTz, thirdTz] = DEFAULT_FLAKY_TZ_VARIANTS;
  fs.writeFileSync(path.join(repoRoot, 'vitest.config.mjs'), 'export default { test: { globals: true, maxWorkers: 1 } };\n');
  // Count actual child executions independently of Watcher's tally.
  fs.writeFileSync(path.join(repoRoot, suite), `
    import fs from 'node:fs';
    test('timezone-sensitive suite', () => {
      const trials = ${JSON.stringify(trials)};
      fs.appendFileSync(trials, process.env.TZ + '\\n');
      expect(process.env.TZ).toBe('UTC');
    });
  `);
  const head = commit(repoRoot, 'local timezone suite');

  const { result, state, details } = await runShift({
    repoRoot, stateDir, watchRoundRuns: 2, flakyRuns: 1,
    lanes: ['lane_b_flaky_test'], flakySuites: ['missing.test.mjs', suite],
  });
  expect(result.reason).toBe('idle_done');
  expect(fs.readFileSync(trials, 'utf8').trim().split('\n')).toEqual(['UTC', secondTz, thirdTz]);
  expect(state?.doneRounds).toEqual(['round-1', 'round-2', 'round-3']);
  expect(state?.flaky).toMatchObject({
    [flakyKey(suite, head, 'UTC')]: { suite, commit: head, tz: 'UTC', runs: 1, failures: 0, rounds: 1 },
    [flakyKey(suite, head, secondTz)]: { suite, commit: head, tz: secondTz, runs: 1, failures: 1, rounds: 1 },
    [flakyKey(suite, head, thirdTz)]: { suite, commit: head, tz: thirdTz, runs: 1, failures: 1, rounds: 1 },
  });
  expect(details('flaky_round')).toMatchObject([
    { round: 'round-1', suite, commit: head, tz: 'UTC', roundRuns: 1, roundFailures: 0 },
    { round: 'round-2', suite, commit: head, tz: secondTz, roundRuns: 1, roundFailures: 1 },
    { round: 'round-3', suite, commit: head, tz: thirdTz, roundRuns: 1, roundFailures: 1 },
  ]);
}, 25_000);

it('hands off a flaky suite once per commit and publishes a diagnosis without a Fixer job', async () => {
  const repoRoot = initRepo('checkout');
  const stateDir = path.join(scratch, 'state');
  const suite = 'flaky.test.mjs';
  fs.writeFileSync(path.join(repoRoot, suite), '// still listening from earlier tests\n');
  const first = commit(repoRoot, 'first suite version');
  const timezone = DEFAULT_FLAKY_TZ_VARIANTS[0];
  let runs = 0;
  const shuffles: string[] = [];
  const flakyTrialRunner: NonNullable<CrewToolsDeps['flakyTrialRunner']> = async ({ tz, shuffleSeed }) => {
    if (shuffleSeed != null) shuffles.push(tz);
    const passed = tz !== timezone || runs++ % 2 === 0;
    return { tz, shuffleSeed: shuffleSeed ?? null, passed, exitCode: passed ? 0 : 1, durationMs: 1,
      failingTests: passed ? [] : ['example'], failingAssertions: passed ? [] : ['example assertion'], errorExcerpt: null };
  };
  const options = { repoRoot, stateDir, flakyRuns: 4, watchRoundRuns: 2, flakySuites: [suite],
    lanes: ['lane_b_flaky_test'] as const };
  const { result } = await runShift(options, { flakyTrialRunner });
  const morning = () => JSON.parse(fs.readFileSync(result.morningJsonPath, 'utf8'));
  expect(morning().flakyDiagnoses).toMatchObject([{ baseCommit: first, diagnosisOnly: true,
    rerunStatistics: { timezone, baseRuns: 4, baseFailures: 2 } }]);
  expect(fs.readFileSync(result.reportPath, 'utf8')).not.toContain('fix_job');
  expect(shuffles).toEqual([timezone, timezone]);

  const repeat = await runShift({ ...options, shiftId: 'repeat' }, { flakyTrialRunner });
  expect(repeat.state?.doneRounds).toEqual([]);
  expect(shuffles).toHaveLength(2);
  fs.appendFileSync(path.join(repoRoot, suite), '// new commit\n');
  const second = commit(repoRoot, 'second suite version');
  await runShift({ ...options, shiftId: 'second' }, { flakyTrialRunner });
  expect(morning().flakyDiagnoses.map((row: { baseCommit: string }) => row.baseCommit)).toEqual([second, first]);
  expect(shuffles).toEqual([timezone, timezone, timezone, timezone]);
}, 25_000);
