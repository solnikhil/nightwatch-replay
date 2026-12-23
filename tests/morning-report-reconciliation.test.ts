import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CrewJournal } from '../src/crew/journal.js';
import { CrewMailbox } from '../src/crew/mailbox.js';
import { rebuildCrewExport } from '../src/crew/roles/reporter.js';
import { FLAKY_DIAGNOSIS_STEP } from '../src/crew/roles/scout.js';
import { RunLog } from '../src/crew/runlog.js';
import { SonarGateStore } from '../src/crew/sonar-gates.js';
import { NightwatchLedgerStore } from '../src/ledger-store.js';
import {
  approveMorningCandidate,
  buildMorningReport,
  normalizeLogicalRunId,
  resolveEffectiveSonarGate,
} from '../src/morning-report.js';
import { computeReceiptDigest } from '../src/receipt.js';
import {
  verifyPostRecoveryInvariants,
  type RecoveryProofVerification,
  type RecoverySnapshot,
} from '../src/recovery-proof.js';
import {
  VERIFIER_VERSION,
  type CommitBoundReceipt,
  type DifferentialReplayResult,
  type FrozenEvidenceBundle,
  type SonarGateResult,
} from '../src/types.js';
import { emptyWatchState, writeWatchState } from '../src/watch-shift.js';
import { finding } from './crew-fakes.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const BASE_SHA = '71b7be542490e6b7b342e4cf6873af592fbc1833';
const HEAD_50 = '8e298f57c8cbaa7ad8891c9685816f7545952f32';
const WRONG_HEAD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function makeStaticReceipt(params: {
  runId: string;
  findingId: string;
  headCommit: string;
  prKey: string;
  issuedAt: string;
}): CommitBoundReceipt {
  const unsigned: Omit<CommitBoundReceipt, 'receiptDigest'> = {
    receiptId: `rcpt_${params.runId}`,
    schemaVersion: 1,
    verifierVersion: VERIFIER_VERSION,
    evidenceKind: 'static_recheck',
    runId: params.runId,
    omegaRunId: `omega_${params.runId}`,
    omegaProofReceiptId: `opr_${params.runId}`,
    findingId: params.findingId,
    findingFingerprint: `fp_${params.findingId}`,
    repoRoot: '/fake/umami',
    baseCommit: BASE_SHA,
    headCommit: params.headCommit,
    evidenceBundleId: `ev_${params.runId}`,
    evidenceSha256: 'a'.repeat(64),
    patchSha256: 'b'.repeat(64),
    protectedTestsDigest: 'c'.repeat(64),
    protectedTestsPreserved: true,
    additiveTestFiles: [],
    differentialVerdict: 'fixed',
    baseReproducedDefect: true,
    headFixedDefect: true,
    headPublicTestsPassed: false,
    headPublicTestsOutcome: 'not_run',
    sonarGate: {
      status: 'unavailable',
      graphAvailable: false,
      commitBound: false,
      expectedHeadCommit: params.headCommit,
      analyzedCommitSha: null,
      hostUrl: null,
      projectKey: 'solnikhil_umami',
      pullRequestKey: null,
      qualityGateStatus: null,
      reason: 'No PR exists yet at verification time.',
      recommendedPrState: 'draft',
      checkedAt: params.issuedAt,
    },
    prState: 'draft',
    prIdempotencyKey: params.prKey,
    spendSummary: {
      maxBudgetUsd: 0.35,
      totalReservedUsd: 0.35,
      totalSettledUsd: 0.076087,
      attemptsUsed: 1,
      maxAttempts: 2,
    },
    issuedAt: params.issuedAt,
  };
  return { ...unsigned, receiptDigest: computeReceiptDigest(unsigned) };
}

function makeStaticReplay(params: {
  runId: string;
  headCommit: string;
  executedAt: string;
}): DifferentialReplayResult {
  return {
    replayId: `rpl_${params.runId}`,
    runId: params.runId,
    verifierVersion: VERIFIER_VERSION,
    evidenceKind: 'static_recheck',
    baseCommit: BASE_SHA,
    headCommit: params.headCommit,
    evidenceSha256: 'a'.repeat(64),
    base: {
      commit: BASE_SHA,
      role: 'base',
      independentEvidencePassed: false,
      independentEvidenceExitCode: 1,
      independentEvidenceOutput: 'flagged construct present',
      publicTestsPassed: false,
      publicTestsOutcome: 'not_run',
      publicTestsExitCode: 125,
      publicTestsSummary: 'Not run: no public test files selected',
      additiveTestsRun: [],
      additiveTestsPassed: false,
      additiveTestsOutcome: 'not_run',
      additiveTestsOutput: '',
      durationMs: 1200,
      executedAt: params.executedAt,
    },
    head: {
      commit: params.headCommit,
      role: 'head',
      independentEvidencePassed: true,
      independentEvidenceExitCode: 0,
      independentEvidenceOutput: 'flagged construct removed',
      publicTestsPassed: false,
      publicTestsOutcome: 'not_run',
      publicTestsExitCode: 125,
      publicTestsSummary: 'Not run: no public test files selected',
      additiveTestsRun: [],
      additiveTestsPassed: false,
      additiveTestsOutcome: 'not_run',
      additiveTestsOutput: '',
      durationMs: 1100,
      executedAt: params.executedAt,
    },
    differentialVerdict: 'fixed',
    protectedTestsAudit: {
      passed: true,
      preExistingCount: 251,
      modifiedFiles: [],
      deletedFiles: [],
      additiveTestFiles: [],
      snapshotDigest: 'c'.repeat(64),
    },
    executedAt: params.executedAt,
  };
}

function makePassedGate(pr: number, headCommit: string, checkedAt: string): SonarGateResult {
  return {
    status: 'passed',
    graphAvailable: true,
    commitBound: true,
    expectedHeadCommit: headCommit,
    analyzedCommitSha: headCommit,
    hostUrl: 'https://sonarcloud.io',
    projectKey: 'solnikhil_umami',
    pullRequestKey: String(pr),
    qualityGateStatus: 'OK',
    newIssuesCount: 0,
    analysisDate: '2026-12-23T04:37:44+0000',
    reason: 'Sonar PR candidate quality gate passed (OK) and commit-bound to candidate head.',
    recommendedPrState: 'ready',
    checkedAt,
  };
}

describe('Morning Report reconciliation & exact Sonar matching', () => {
  it('normalizes crew job attempt/verify suffixes without mangling non-crew run IDs', () => {
    expect(normalizeLogicalRunId('job-23e4ce336a332608')).toBe('job-23e4ce336a332608');
    expect(normalizeLogicalRunId('job-23e4ce336a332608-a1')).toBe('job-23e4ce336a332608');
    expect(normalizeLogicalRunId('job-23e4ce336a332608-verify')).toBe('job-23e4ce336a332608');
    expect(normalizeLogicalRunId('umami-sonar-s7767-m2')).toBe('umami-sonar-s7767-m2');
  });

  it('matches later sonar-gates evidence only on exact PR number and exact candidate head SHA', () => {
    const stateDir = makeTempDir('nw-sonar-match-');
    const gates = new SonarGateStore(stateDir);
    const receipt = makeStaticReceipt({
      runId: 'job-23e4ce336a332608',
      findingId: 'sonar_bug_554eac8f1fb2f224d5ed208f',
      headCommit: HEAD_50,
      prKey: 'idem-50',
      issuedAt: '2026-12-23T04:36:59.000Z',
    });

    // Wrong head SHA stored for PR #50 must NEVER be borrowed.
    gates.append(50, WRONG_HEAD, makePassedGate(50, WRONG_HEAD, '2026-12-23T04:39:45.000Z'));
    // Wrong PR number stored for HEAD_50 must NEVER be borrowed.
    gates.append(99, HEAD_50, makePassedGate(99, HEAD_50, '2026-12-23T04:39:45.000Z'));

    const prCandidate = {
      idempotencyKey: 'idem-50',
      runId: receipt.runId,
      findingId: receipt.findingId,
      findingFingerprint: receipt.findingFingerprint,
      baseCommit: BASE_SHA,
      headCommit: HEAD_50,
      branchName: 'nightwatch/job-23e4ce336a332608',
      publishMode: 'github_draft_pr' as const,
      prState: 'draft' as const,
      prNumber: 50,
      prUrl: 'https://github.com/solnikhil/umami/pull/50',
      repoFullName: 'solnikhil/umami',
      reconciled: false,
      sonarStatus: 'unavailable',
      createdAt: '2026-12-23T04:37:00.000Z',
      updatedAt: '2026-12-23T04:37:00.000Z',
    };

    expect(resolveEffectiveSonarGate({ stateDir, receipt, prCandidate }).upgradedFromStore).toBe(false);

    // Unbound gate on exact PR #50 + HEAD_50 with wrong analyzedCommitSha must also be refused.
    gates.append(50, HEAD_50, {
      ...makePassedGate(50, HEAD_50, '2026-12-23T04:39:00.000Z'),
      analyzedCommitSha: WRONG_HEAD,
    });
    expect(resolveEffectiveSonarGate({ stateDir, receipt, prCandidate }).upgradedFromStore).toBe(false);

    // Exact PR #50 + exact HEAD_50 commit-bound pass upgrades effective gate.
    gates.append(50, HEAD_50, makePassedGate(50, HEAD_50, '2026-12-23T04:39:45.000Z'));
    const resolved = resolveEffectiveSonarGate({ stateDir, receipt, prCandidate });
    expect(resolved.upgradedFromStore).toBe(true);
    expect(resolved.gate.status).toBe('passed');
    expect(resolved.gate.qualityGateStatus).toBe('OK');
    expect(resolved.gate.newIssuesCount).toBe(0);
    expect(resolved.gate.analyzedCommitSha).toBe(HEAD_50);
  });

  it('reconciles 6h30 elapsed vs repair window, overhead, 2 restarts, exact Sonar, static/not_run drafts, scout, watcher, and read-only export', async () => {
    const stateDir = makeTempDir('nw-reconcile-state-');
    const runsDir = makeTempDir('nw-reconcile-runs-');
    const runId = 'crew-20261223042758253';
    const startedAtMs = Date.parse('2026-12-23T04:27:58.253Z');
    const deadlineMs = startedAtMs + 6.5 * 3600 * 1000;
    const endedAtMs = deadlineMs + 348;

    fs.writeFileSync(
      path.join(stateDir, 'crew-run.json'),
      JSON.stringify({ runId, startedAtMs, deadlineMs, resumeCount: 2, status: 'finished', budgetCapUsd: 8 }),
      'utf8',
    );
    fs.mkdirSync(path.join(stateDir, 'reports'), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'reports', 'morning-report.json'),
      JSON.stringify({ crewActivity: { runId, endedAtMs } }),
      'utf8',
    );

    // Seed ledger with 2 logical jobs (1 verified -> PR #50, 1 failed attempt with -a1 suffix)
    const jobOk = 'job-23e4ce336a332608';
    const jobFail = 'job-54713353b98984fa';
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    try {
      const makeEv = (id: string, fid: string): FrozenEvidenceBundle => ({
        bundleId: `ev_${id}`,
        runId: id,
        findingId: fid,
        repoRoot: '/fake/umami',
        baseCommit: BASE_SHA,
        evidenceDir: path.join(stateDir, 'evidence', `ev_${id}`),
        reproTestPath: 'repro.test.mjs',
        findingJsonPath: 'finding.json',
        manifestPath: 'manifest.json',
        evidenceSha256: 'a'.repeat(64),
        files: [],
        frozenAt: '2026-12-23T04:29:00.000Z',
        evidenceKind: 'static_recheck',
      });
      ledger.saveEvidenceBundle(makeEv(jobOk, 'sonar_bug_554eac8f1fb2f224d5ed208f'));
      ledger.saveEvidenceBundle(makeEv(jobFail, 'sonar_bug_388819c7abae4096dc536bb6'));

      const r1 = ledger.reservePrelaunchSpend({ runId: `${jobFail}-a1`, attemptIndex: 1, reserveUsd: 0.35, maxBudgetUsd: 8, maxAttempts: 2 });
      ledger.settleSpendReservation(r1.reservationId, 0.071751, 'failed');
      ledger.recordRepairAttempt(`${jobFail}-a1`, {
        attemptIndex: 1,
        reservationId: r1.reservationId,
        tirionSessionId: 'sess_fail',
        status: 'failed',
        worktreePath: '/tmp/wt1',
        worktreeHead: null,
        patchSha256: null,
        diffStat: null,
        exitCode: 1,
        durationMs: 74786,
        stdoutLogPath: 'out.log',
        stderrLogPath: 'err.log',
        errorSummary: 'step limit reached',
        startedAt: '2026-12-23T04:29:24.981Z',
        endedAt: '2026-12-23T04:30:39.767Z',
        usage: { inputTokens: 100, outputTokens: 20, estimatedUsd: 0.071751, modelSteps: 12, provider: 'claude_code', model: 'haiku' },
      });

      const r2 = ledger.reservePrelaunchSpend({ runId: `${jobOk}-a1`, attemptIndex: 1, reserveUsd: 0.35, maxBudgetUsd: 8, maxAttempts: 2 });
      ledger.settleSpendReservation(r2.reservationId, 0.076087, 'settled');
      ledger.recordRepairAttempt(`${jobOk}-a1`, {
        attemptIndex: 1,
        reservationId: r2.reservationId,
        tirionSessionId: 'sess_ok',
        status: 'succeeded',
        worktreePath: '/tmp/wt2',
        worktreeHead: HEAD_50,
        patchSha256: 'b'.repeat(64),
        diffStat: '1 file changed, 1 insertion(+), 1 deletion(-)',
        exitCode: 0,
        durationMs: 77689,
        stdoutLogPath: 'out2.log',
        stderrLogPath: 'err2.log',
        errorSummary: null,
        startedAt: '2026-12-23T04:34:32.204Z',
        endedAt: '2026-12-23T04:35:49.893Z',
        usage: { inputTokens: 100, outputTokens: 20, estimatedUsd: 0.076087, modelSteps: 4, provider: 'claude_code', model: 'haiku' },
      });

      const receipt = makeStaticReceipt({
        runId: jobOk,
        findingId: 'sonar_bug_554eac8f1fb2f224d5ed208f',
        headCommit: HEAD_50,
        prKey: 'idem-50',
        issuedAt: '2026-12-23T05:09:12.186Z',
      });
      ledger.saveReceipt(receipt);
      ledger.recordReplay(makeStaticReplay({ runId: jobOk, headCommit: HEAD_50, executedAt: '2026-12-23T05:09:12.186Z' }));
      ledger.stagePrCandidateIdempotent({
        idempotencyKey: 'idem-50',
        runId: jobOk,
        findingId: receipt.findingId,
        baseCommit: BASE_SHA,
        headCommit: HEAD_50,
        branchName: `nightwatch/${jobOk}`,
        publishMode: 'github_draft_pr',
        prState: 'draft',
        prNumber: 50,
        prUrl: 'https://github.com/solnikhil/umami/pull/50',
        repoFullName: 'solnikhil/umami',
        reconciled: false,
        sonarStatus: 'unavailable',
        title: 'Fix unhandled promise',
        bodyMarkdown: 'draft body',
      });
    } finally {
      ledger.close();
    }
    // Pin spend_reservations timestamps to the fixture repair window
    const rawDb = new DatabaseSync(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    rawDb.exec(`UPDATE spend_reservations SET created_at = '2026-12-23T04:29:24.981Z', updated_at = '2026-12-23T04:35:49.893Z'`);
    rawDb.close();

    // Prepared metadata for finding details
    fs.mkdirSync(path.join(stateDir, 'crew-tools', 'prepared'), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'crew-tools', 'prepared', `${jobOk}.json`),
      JSON.stringify({
        analysis: {
          baseCommit: BASE_SHA,
          analyzedAt: '2026-12-23T04:27:59.487Z',
          source: 'sonarcloud',
          selectedFinding: {
            findingId: 'sonar_bug_554eac8f1fb2f224d5ed208f',
            ruleId: 'typescript:S9383',
            severity: 'medium',
            file: 'src/app/(main)/console/[websiteId]/TestConsolePage.tsx',
            symbol: 'TestConsolePage.handleRunRevenue',
            line: 48,
            title: 'Promises must be awaited or handled.',
            source: 'sonarcloud',
            sonarProjectKey: 'solnikhil_umami',
            sonarIssueKey: 'AaKZUsmUvgEq35w5fd6Q',
            sonarIssueUrl: 'https://sonarcloud.io/project/issues?id=solnikhil_umami&issues=AaKZUsmUvgEq35w5fd6Q',
          },
          publicTestCoverage: [],
        },
      }),
      'utf8',
    );

    // Exact PR #50 + HEAD_50 post-PR Sonar gate pass
    new SonarGateStore(stateDir).append(50, HEAD_50, makePassedGate(50, HEAD_50, '2026-12-23T04:39:45.041Z'));

    // Crew budget.jsonl (2 reserve + 2 settle = 4 events)
    fs.writeFileSync(
      path.join(stateDir, 'budget.jsonl'),
      [
        JSON.stringify({ t: 'reserve', id: 'rsv-1', jobId: jobFail, attempt: 1, usd: 0.35, at: '2026-12-23T04:29:20.000Z' }),
        JSON.stringify({ t: 'settle', id: 'rsv-1', usd: 0.071751, at: '2026-12-23T04:30:39.771Z' }),
        JSON.stringify({ t: 'reserve', id: 'rsv-2', jobId: jobOk, attempt: 1, usd: 0.35, at: '2026-12-23T04:34:27.849Z' }),
        JSON.stringify({ t: 'settle', id: 'rsv-2', usd: 0.076087, at: '2026-12-23T04:35:49.896Z' }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Watch state with tracked timers leaving 331724 ms overhead
    const watch = emptyWatchState(runId, startedAtMs);
    writeWatchState(stateDir, {
      ...watch,
      accounting: { repairMs: 2124035, driftMs: 2010721, flakyMs: 18933868, idleMs: 0 },
      doneRounds: ['r1', 'r2'],
      flaky: {
        'src/tracker/index.test.ts|base|UTC': {
          suite: 'src/tracker/index.test.ts',
          commit: BASE_SHA,
          tz: 'UTC',
          runs: 10,
          failures: 1,
          rounds: 2,
        },
      },
      drift: { ...watch.drift, fetches: 25, backlogSteps: 124, arrivedSteps: 2 },
    });

    // Run log with Scout ticks, skips, Publisher sonar poll, Watcher handoffs, and controller stopping
    const log = new RunLog(path.join(stateDir, 'runs'), runId);
    log.write('controller', '-', 'start', 'owner shift:23936');
    log.write('scout', `${runId}-watch-2`, 'step_start', 'Scout tick (schedule)');
    log.write('controller', '-', 'start', 'owner shift:21332');
    log.write('scout', `${runId}-watch-2`, 'step_start', 'Scout tick (schedule)');
    log.write('scout', `${runId}-watch-2`, 'step_end', 'Scout tick (schedule) (10 ms): done');
    log.write('watcher', '-', 'step_start', 'Drift check at abc');
    log.write('controller', '-', 'start', 'owner shift:10264');
    log.write('watcher', '-', 'step_start', 'Drift check at abc');
    log.write('watcher', '-', 'step_end', 'Drift check at abc (10 ms): done');
    log.write('scout', runId, 'step_end', 'Scout tick (run start) (20692 ms): found 66 Sonar candidate(s); admitted 17');
    log.write('scout', 'job-skip-1', 'skipped', 'open PR #1 already covers f1; nothing spent');
    log.write('scout', 'job-skip-2', 'skipped', 'open PR #2 already covers f2; nothing spent');
    log.write('scout', `${runId}-watch-1`, 'step_end', 'Scout tick (schedule) (19911 ms): found 66 Sonar candidate(s); admitted 0');
    log.write('watcher', '-', 'handoff', 'watcher -> scout: tick because schedule');
    log.write('watcher', 'drift:["solnikhil/umami#14","a","b"]', 'handoff', 'watcher -> reporter: needs_human because conflict');
    log.write('watcher', 'drift:["solnikhil/umami#14","a","c"]', 'handoff', 'watcher -> reporter: needs_human because conflict');
    log.write('publisher', jobOk, 'step_end', 'SonarQube poll for PR #50 (4122 ms): SonarQube passed; public tests not_run; left as draft');
    log.write('controller', '-', 'stopping', 'deadline');

    // Mailbox + Journal including completed diagnosis-only flaky job (must NOT be unfinished_job!)
    const mailbox = await CrewMailbox.open(path.join(stateDir, 'mailbox.json'), runId);
    const journal = CrewJournal.open(path.join(stateDir, 'journal.json'));
    const flakyJobId = `flaky-suite:${JSON.stringify(['src/tracker/index.test.ts', BASE_SHA])}`;
    await mailbox.send('watcher', 'scout', {
      kind: 'flaky_detected',
      jobId: flakyJobId,
      attempt: 1,
      commit: BASE_SHA,
      detection: {
        suiteFile: 'src/tracker/index.test.ts',
        baseCommit: BASE_SHA,
        runs: 45,
        failures: 2,
        flakeRate: 0.0444,
        wilsonCi95: [0.0123, 0.1483],
        classification: 'flaky',
        timezone: 'Asia/Kolkata',
        trials: [],
        detectedAt: '2026-12-23T06:00:00.000Z',
      },
    });
    await journal.step(flakyJobId, FLAKY_DIAGNOSIS_STEP, () => ({ json: JSON.stringify({ summary: 'diagnosis only' }) }));
    await journal.step(flakyJobId, `scout-batch:${runId}`, () => ({ json: JSON.stringify([]) }));
    await mailbox.send('verifier', 'publisher', {
      kind: 'verified',
      jobId: jobOk,
      attempt: 1,
      commit: HEAD_50,
      evidence: {},
      publicTests: { outcome: 'not_run', reason: 'no public test files selected' },
      additiveTests: { outcome: 'not_run', reason: 'none added' },
    });
    await mailbox.send('publisher', 'reporter', {
      kind: 'pr_blocked',
      jobId: jobOk,
      attempt: 1,
      commit: HEAD_50,
      pr: 50,
      outcomeId: 'initial',
      reason: 'public tests not_run; left as draft',
    });
    await journal.step(jobOk, 'job', () => ({ json: JSON.stringify({ finding, repoBase: BASE_SHA, runId }) }));

    // Persisted 2-cycle recovery-proof-report.json (one with a delivery in flight, one without)
    const snapBase = (phase: RecoverySnapshot['phase'], resumeCount: number, running: boolean, rows: RecoverySnapshot['spendReservations']): RecoverySnapshot => ({
      capturedAt: phase === 'pre_kill' ? '2026-12-23T04:59:54.194Z' : phase === 'post_kill' ? '2026-12-23T04:59:58.627Z' : '2026-12-23T05:00:31.749Z',
      phase,
      stateDir: 'C:\\Users\\private-user\\secret-workspace\\.nightwatch-crew-v3',
      controllerPid: 23936,
      shiftRun: { shiftId: runId, status: phase === 'post_recovery' ? 'completed' : 'running', startedAt: new Date(startedAtMs).toISOString(), deadlineAt: new Date(deadlineMs).toISOString(), resumeCount, budgetCapUsd: 8 } as unknown as RecoverySnapshot['shiftRun'],
      omegaRuns: [
        {
          omegaRunId: 'mailbox:d-a4f2b4ed42b20ec25982453b',
          nightwatchRunId: 'mailbox:d-a4f2b4ed42b20ec25982453b',
          status: running ? 'running' : 'succeeded',
          lastCompletedStage: null,
          checkpointReasons: running ? [] : ['recovered_stale:crew'],
        },
      ],
      spendReservations: rows,
      unsettledReservations: [],
      activeWorkerLeases: [],
      ledgerPrCandidates: [],
      openGitHubPrs: [],
      liveProcessTree: [],
      liveTirionPids: [],
    });
    const combinedRows: RecoverySnapshot['spendReservations'] = [
      { reservationId: 'res_1', runId: `${jobFail}-a1`, attemptIndex: 1, status: 'failed', reservedUsd: 0.35, settledUsd: 0.071751, createdAt: '2026-12-23T04:29:20.000Z', updatedAt: '2026-12-23T04:30:39.771Z' },
      { reservationId: 'rsv-1', runId: jobFail, attemptIndex: 1, crewEnvelope: true, status: 'settled', reservedUsd: 0.35, settledUsd: 0.071751, createdAt: '2026-12-23T04:29:20.000Z', updatedAt: '2026-12-23T04:30:39.771Z' },
      { reservationId: 'res_2', runId: `${jobOk}-a1`, attemptIndex: 1, status: 'settled', reservedUsd: 0.35, settledUsd: 0.076087, createdAt: '2026-12-23T04:34:27.849Z', updatedAt: '2026-12-23T04:35:49.896Z' },
      { reservationId: 'rsv-2', runId: jobOk, attemptIndex: 1, crewEnvelope: true, status: 'settled', reservedUsd: 0.35, settledUsd: 0.076087, createdAt: '2026-12-23T04:34:27.849Z', updatedAt: '2026-12-23T04:35:49.896Z' },
    ];
    const c1Pre = snapBase('pre_kill', 0, true, combinedRows);
    const c1PostKill = snapBase('post_kill', 0, false, combinedRows);
    const c1PostRec = { ...snapBase('post_recovery', 1, false, combinedRows), shiftRun: { ...c1Pre.shiftRun!, status: 'running', resumeCount: 1 } as RecoverySnapshot['shiftRun'] };
    const c2Pre = { ...snapBase('pre_kill', 1, false, combinedRows), capturedAt: '2026-12-23T06:04:02.741Z' };
    const c2PostKill = { ...snapBase('post_kill', 1, false, combinedRows), capturedAt: '2026-12-23T06:04:07.885Z' };
    const c2PostRec = { ...snapBase('post_recovery', 2, false, combinedRows), capturedAt: '2026-12-23T10:58:01.603Z' };
    const v1 = verifyPostRecoveryInvariants({ mode: 'automated_taskkill', preKill: c1Pre, postKill: c1PostKill, postRecovery: c1PostRec, allowActiveNextWorker: true });
    const v2 = verifyPostRecoveryInvariants({ mode: 'automated_taskkill', preKill: c2Pre, postKill: c2PostKill, postRecovery: c2PostRec, previousKills: [c1PostKill] });
    const savedProof: RecoveryProofVerification = {
      verifiedAt: '2026-12-23T10:58:02.979Z',
      passed: true,
      mode: 'automated_taskkill',
      killDelayMs: 5687989,
      killedPid: 21332,
      killMethod: 'taskkill',
      plannedKills: 2,
      executedKills: 2,
      plannedKillDelaysMs: [1912046, 5687989],
      cycles: [
        { cycleIndex: 1, plannedDelayMs: 1912046, actualElapsedMs: 1923970, killedPid: 23936, killMethod: 'taskkill', passed: v1.passed, invariants: v1.invariants, preKill: c1Pre, postKill: c1PostKill, postRecovery: c1PostRec },
        { cycleIndex: 2, plannedDelayMs: 5687989, actualElapsedMs: 5772817, killedPid: 21332, killMethod: 'taskkill', passed: v2.passed, invariants: v2.invariants, preKill: c2Pre, postKill: c2PostKill, postRecovery: c2PostRec },
      ],
      invariants: v2.invariants,
      preKill: c2Pre,
      postKill: c2PostKill,
      postRecovery: c2PostRec,
    };
    fs.writeFileSync(path.join(stateDir, 'recovery-proof-report.json'), JSON.stringify(savedProof, null, 2), 'utf8');

    // Snapshot mtimes of source stateDir files to verify read-only rebuild
    const beforeMtime = fs.statSync(path.join(stateDir, 'crew-run.json')).mtimeMs;

    const rebuilt = await rebuildCrewExport({ stateDir, runsDir, capUsd: 8 });
    expect(fs.statSync(path.join(stateDir, 'crew-run.json')).mtimeMs).toBe(beforeMtime);

    const json = JSON.parse(fs.readFileSync(path.join(runsDir, 'morning-report.json'), 'utf8'));
    const html = fs.readFileSync(path.join(runsDir, 'morning-report.html'), 'utf8');
    const summaryMd = fs.readFileSync(path.join(runsDir, 'summary.md'), 'utf8');
    const proofMd = fs.readFileSync(path.join(runsDir, 'recovery-proof-report.md'), 'utf8');
    const proofJson = JSON.parse(fs.readFileSync(path.join(runsDir, 'recovery-proof-report.json'), 'utf8'));

    // 1. Shift window (6h30m) vs repair window (39m47s)
    expect(json.shiftSummary.shiftWindow.durationMs).toBe(23400348);
    expect(json.shiftSummary.repairWindow.durationMs).toBe(2387205);
    expect(html).toContain('6h 30m 0s');
    expect(html).toContain('39m 47s');
    expect(summaryMd).toContain('Elapsed wall time: 23400348 ms (6h 30m 0s).');
    expect(summaryMd).toContain('Repair window: 39m 47s (2387205 ms');

    // 2. Time totals include overhead and sum to elapsed
    expect(json.timeAccounting.elapsedMs).toBe(23400348);
    expect(json.timeAccounting.overheadMs).toBe(331724);
    expect(
      json.timeAccounting.repairMs +
        json.timeAccounting.driftMs +
        json.timeAccounting.flakyMs +
        json.timeAccounting.idleMs +
        json.timeAccounting.overheadMs,
    ).toBe(json.timeAccounting.elapsedMs);
    expect(html).toContain('Overhead (controller and restarts)');
    expect(summaryMd).toContain('Overhead (controller and restarts) 331724 ms (5m 32s)');

    // 3. 2 automated controller restarts (one Scout tick and one drift check cut off)
    expect(json.shiftSummary.recoveries.totalCount).toBe(2);
    expect(json.shiftSummary.recoveries.controllerRestartCount).toBe(2);
    expect(json.shiftSummary.recoveries.crashRecoveryCount).toBe(0);
    expect(json.shiftSummary.recoveries.explainedRestartCount).toBe(2);
    expect(html).toContain('2 automated restarts · interrupted work recorded for 2');
    expect(json.attention.headline).toBe('Good morning. The one repair is not ready to approve.');
    expect(html).toContain('<h1>The one repair is not ready to approve.</h1>');
    // A check that never ran is a wall. It must not look passed or failed.
    expect(html).toContain('<li class="gate gate-gap"><span class="gate-name">Public tests</span><span class="gate-value">Not run</span>');
    expect(summaryMd).toContain('## Controller restarts & recovery');
    expect(summaryMd).toContain('2 automated controller restart(s); what was interrupted is recorded for 2.');
    expect(summaryMd).toContain('cut off watcher step "Drift check at abc", which was started again after the restart');
    expect(summaryMd).toContain('work in flight finished after the restart (mailbox:d-a4f2b4ed42b20ec25982453b)');
    expect(summaryMd).not.toContain('between tasks');

    // 4. Stale pre-PR Sonar corrected by exact PR #50 + HEAD_50, while public tests remain not_run and draft stays blocked
    const card = json.decisionQueue[0];
    expect(card.sonarGate.status).toBe('passed');
    expect(card.sonarGate.qualityGateStatus).toBe('OK');
    expect(card.sonarGate.newIssuesCount).toBe(0);
    expect(card.sonarGate.commitBound).toBe(true);
    expect(card.receipt.headMatchesSonar).toBe(true);
    expect(card.evidenceKind).toBe('static_recheck');
    expect(card.publicTests.outcome).toBe('not_run');
    expect(card.pr.prState).toBe('draft');
    expect(card.approvalEligibility.canApprove).toBe(false);
    expect(card.approvalEligibility.blockers).toEqual([
      'Public tests were not run on candidate head (not evidence of a pass).',
    ]);
    expect(card.finding.ruleId).toBe('typescript:S9383');
    expect(card.finding.file).toBe('src/app/(main)/console/[websiteId]/TestConsolePage.tsx');
    expect(html).not.toContain('Sonar PR gate is not bound to this commit SHA');
    expect(html).toContain('static re-check only; public tests not run on candidate head');

    // Controller approve must still refuse draft because public tests are not_run (even though Sonar passed)
    const approveRes = approveMorningCandidate({
      stateDir,
      runId: jobOk,
      confirm: true,
      expectedHeadCommit: HEAD_50,
    });
    expect(approveRes.ok).toBe(false);
    if (!approveRes.ok) {
      expect(approveRes.blockers).toEqual(['Public tests were not run.']);
    }

    // 5. Attempted runs deduplicated (2 logical jobs, NOT 4!), findingId resolved on -a1 failed attempt
    expect(json.shiftSummary.counts.attemptedRuns).toBe(2);
    expect(json.shiftSummary.counts.verifiedRuns).toBe(1);
    expect(json.shiftSummary.counts.failedOrIncompleteRuns).toBe(1);
    expect(json.rejectedAttempts[0].findingId).toBe('sonar_bug_388819c7abae4096dc536bb6');

    // 6. Scout populated (no invented totalOpenIssues) & Watcher totals clarified
    expect(json.shiftSummary.scout.available).toBe(true);
    expect(json.shiftSummary.scout.totalOpenIssues).toBeNull();
    expect(json.shiftSummary.scout.replayableIssues).toBe(66);
    expect(json.shiftSummary.scout.admittedJobs).toBe(17);
    expect(json.shiftSummary.scout.skippedIssues).toBe(2);
    expect(json.shiftSummary.scout.scoutScansCompleted).toBe(3);
    expect(summaryMd).toContain('3 total Scout scans incl. initial');
    expect(summaryMd).toContain('1 Publisher SonarQube PR checks');
    expect(summaryMd).toContain('10 flaky trials');
    expect(summaryMd).toContain('1 distinct PRs alarmed');

    // 7. Completed diagnosis-only flaky job is NOT reported as unfinished_job
    expect(json.crewActivity.problems.some((p: { kind: string }) => p.kind === 'unfinished_job')).toBe(false);

    // 8. Recovery proof exported with provenance, distinct reservations (2, not 4), and no private paths
    expect(rebuilt.recoveryProof?.passed).toBe(true);
    expect(proofJson.provenance.budgetLogSummary.totalEvents).toBe(4);
    expect(proofJson.provenance.budgetLogSummary.distinctReservations).toBe(2);
    expect(proofMd).toContain('2 distinct spend reservations (2 settled; 2 inner ledger settlements matched to crew envelopes)');
    expect(proofMd).not.toContain('private-user');
    expect(JSON.stringify(proofJson)).not.toContain('private-user');

    // Also verify buildMorningReport standalone agrees on window & counts
    const standalone = await buildMorningReport({ stateDir, shiftBudgetCapUsd: 8, recordedOnly: true });
    expect(standalone.shiftSummary.shiftWindow.durationMs).toBe(23400348);
    expect(standalone.shiftSummary.counts.attemptedRuns).toBe(2);
    expect(standalone.shiftSummary.recoveries.controllerRestartCount).toBe(2);
  });
});
