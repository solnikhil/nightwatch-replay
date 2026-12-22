import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchGitHubPrHeadState } from '../src/github-publisher.js';
import { NightwatchLedgerStore } from '../src/ledger-store.js';
import {
  approveMorningCandidate,
  buildMorningReport,
  parseDiffStatSummary,
  rejectMorningCandidate,
} from '../src/morning-report.js';
import {
  escapeHtml,
  exportMorningReportArtifacts,
  renderMorningReportHtml,
  sanitizeExternalUrl,
} from '../src/morning-report-html.js';
import { OmegaCheckpointEngine } from '../src/omega-checkpoints.js';
import { claimRun } from './fixtures/omega-run.mjs';
import { computeReceiptDigest } from '../src/receipt.js';
import type { NineAmReportData } from '../src/report-html.js';
import { startReportServer } from '../src/report-server.js';
import {
  VERIFIER_VERSION,
  type CommitBoundReceipt,
  type DifferentialReplayResult,
  type FrozenEvidenceBundle,
  type SonarGateResult,
} from '../src/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const FAKE_ALLOWED_REPOS = new Set(['local-fake/test-repo']);

function makeSignedReceipt(overrides: Partial<Omit<CommitBoundReceipt, 'receiptDigest'>> = {}): CommitBoundReceipt {
  const baseCommit = overrides.baseCommit ?? '1111111111111111111111111111111111111111';
  const headCommit = overrides.headCommit ?? '2222222222222222222222222222222222222222';
  const defaultSonar: SonarGateResult = {
    status: 'passed',
    graphAvailable: true,
    commitBound: true,
    expectedHeadCommit: headCommit,
    analyzedCommitSha: headCommit,
    hostUrl: 'https://sonarcloud.io',
    projectKey: 'local-fake_test-repo',
    pullRequestKey: '42',
    qualityGateStatus: 'OK',
    newIssuesCount: 0,
    analysisDate: '2026-12-21T17:52:17+0000',
    reason: 'Sonar PR candidate quality gate passed (OK) and commit-bound to candidate head.',
    recommendedPrState: 'ready',
    checkedAt: '2026-12-21T17:53:11.000Z',
  };

  const unsigned: Omit<CommitBoundReceipt, 'receiptDigest'> = {
    receiptId: overrides.receiptId ?? 'rcpt_fake_00000001',
    schemaVersion: 1,
    verifierVersion: VERIFIER_VERSION,
    runId: overrides.runId ?? 'fake-ready-run',
    omegaRunId: overrides.omegaRunId ?? 'omega_fake_1',
    omegaProofReceiptId: overrides.omegaProofReceiptId ?? 'opr_fake_1',
    findingId: overrides.findingId ?? 'sonar_typescript_s7767__src_lib_format_ts__parsetime__',
    findingFingerprint: overrides.findingFingerprint ?? 'fp_1',
    repoRoot: overrides.repoRoot ?? '/fake/repo',
    baseCommit,
    headCommit,
    evidenceBundleId: overrides.evidenceBundleId ?? 'ev_fake_1',
    evidenceSha256: overrides.evidenceSha256 ?? 'a'.repeat(64),
    patchSha256: overrides.patchSha256 ?? 'b'.repeat(64),
    protectedTestsDigest: overrides.protectedTestsDigest ?? 'c'.repeat(64),
    protectedTestsPreserved: overrides.protectedTestsPreserved ?? true,
    additiveTestFiles: overrides.additiveTestFiles ?? [],
    differentialVerdict: overrides.differentialVerdict ?? 'fixed',
    baseReproducedDefect: overrides.baseReproducedDefect ?? true,
    headFixedDefect: overrides.headFixedDefect ?? true,
    headPublicTestsPassed: overrides.headPublicTestsPassed ?? true,
    sonarGate: overrides.sonarGate ?? defaultSonar,
    prState: overrides.prState ?? 'draft',
    prIdempotencyKey: overrides.prIdempotencyKey ?? 'idem_fake_1',
    spendSummary: overrides.spendSummary ?? {
      maxBudgetUsd: 1.0,
      totalReservedUsd: 0.5,
      totalSettledUsd: 0.04,
      attemptsUsed: 1,
      maxAttempts: 2,
    },
    issuedAt: overrides.issuedAt ?? '2026-12-21T17:53:12.000Z',
  };

  return {
    ...unsigned,
    receiptDigest: computeReceiptDigest(unsigned),
  };
}

function makeReplay(params: {
  runId: string;
  replayId: string;
  baseCommit: string;
  headCommit: string;
  verdict?: DifferentialReplayResult['differentialVerdict'];
  executedAt?: string;
}): DifferentialReplayResult {
  const verdict = params.verdict ?? 'fixed';
  return {
    replayId: params.replayId,
    runId: params.runId,
    verifierVersion: VERIFIER_VERSION,
    baseCommit: params.baseCommit,
    headCommit: params.headCommit,
    evidenceSha256: 'a'.repeat(64),
    base: {
      commit: params.baseCommit,
      role: 'base',
      independentEvidencePassed: verdict === 'not_reproduced_on_base',
      independentEvidenceExitCode: verdict === 'not_reproduced_on_base' ? 0 : 1,
      independentEvidenceOutput: 'base output',
      publicTestsPassed: true,
      publicTestsExitCode: 0,
      publicTestsSummary: 'Tests  12 passed (12)',
      additiveTestsRun: [],
      additiveTestsPassed: true,
      additiveTestsOutput: '',
      durationMs: 1200,
      executedAt: params.executedAt ?? '2026-12-21T17:52:00.000Z',
    },
    head: {
      commit: params.headCommit,
      role: 'head',
      independentEvidencePassed: verdict === 'fixed',
      independentEvidenceExitCode: verdict === 'fixed' ? 0 : 1,
      independentEvidenceOutput: 'head output',
      publicTestsPassed: true,
      publicTestsExitCode: 0,
      publicTestsSummary: 'Test Files  1 passed (1)\nTests  12 passed (12)',
      additiveTestsRun: [],
      additiveTestsPassed: true,
      additiveTestsOutput: '',
      durationMs: 1100,
      executedAt: params.executedAt ?? '2026-12-21T17:52:01.000Z',
    },
    differentialVerdict: verdict,
    protectedTestsAudit: {
      passed: true,
      preExistingCount: 251,
      modifiedFiles: [],
      deletedFiles: [],
      additiveTestFiles: [],
      snapshotDigest: 'c'.repeat(64),
    },
    executedAt: params.executedAt ?? '2026-12-21T17:52:02.000Z',
  };
}

function seedReportJson(stateDir: string, params: {
  runId: string;
  receipt: CommitBoundReceipt;
  replay: DifferentialReplayResult;
  title?: string;
  ruleId?: string;
  file?: string;
  line?: number;
  symbol?: string;
  sonarIssueUrl?: string;
  withMinimization?: boolean;
  diffStat?: string;
  prPublishMode?: 'github_draft_pr' | 'local_staged';
  prNumber?: number | null;
  prUrl?: string | null;
  repoFullName?: string | null;
}): void {
  const reportsDir = path.join(stateDir, 'reports', params.runId);
  fs.mkdirSync(reportsDir, { recursive: true });
  const evidence: FrozenEvidenceBundle = {
    bundleId: params.receipt.evidenceBundleId,
    runId: params.runId,
    findingId: params.receipt.findingId,
    repoRoot: '/fake/repo',
    baseCommit: params.receipt.baseCommit,
    evidenceDir: path.join(stateDir, 'evidence', params.receipt.evidenceBundleId),
    reproTestPath: 'repro.test.mjs',
    findingJsonPath: 'finding.json',
    manifestPath: 'manifest.json',
    evidenceSha256: params.receipt.evidenceSha256,
    files: [],
    frozenAt: '2026-12-21T17:48:32.000Z',
    minimization: params.withMinimization
      ? {
          strategy: 'binary_search_numeric_boundary',
          findingId: params.receipt.findingId,
          ruleId: params.ruleId ?? 'typescript:S7767',
          targetFile: params.file ?? 'src/lib/format.ts',
          symbol: params.symbol ?? 'parseTime',
          seedInput: '4294967296',
          minimalInput: '2147483648',
          minimalBoundaryNeighbor: '2147483647',
          evaluationsCount: 33,
          steps: [],
          pathConfirmed: true,
          pathLinesHit: [5, 6, 7, 8, 9],
          oracleDescription: '32-bit overflow oracle',
          baseObservedFailure: 'seconds=-4294967288',
          expectedOracleContract: 'Math.trunc',
          durationMs: 420,
          minimizedAt: '2026-12-21T17:48:30.000Z',
        }
      : undefined,
  };

  const reportData: NineAmReportData = {
    runId: params.runId,
    omegaRunId: params.receipt.omegaRunId,
    generatedAt: '2026-12-21T17:53:12.000Z',
    stateDir,
    analysis: {
      repoRoot: '/fake/repo',
      baseCommit: params.receipt.baseCommit,
      analyzedAt: '2026-12-21T17:48:15.000Z',
      source: params.sonarIssueUrl ? 'sonarcloud' : 'local_static',
      findings: [],
      selectedFinding: {
        findingId: params.receipt.findingId,
        ruleId: params.ruleId ?? 'typescript:S7767',
        severity: 'medium',
        file: params.file ?? 'src/lib/format.ts',
        symbol: params.symbol ?? 'parseTime',
        line: params.line ?? 5,
        column: 15,
        title: params.title ?? 'Use `Math.trunc` instead of `~~`.',
        summary: 'Summary text',
        evidenceSnippet: 'const days = ~~(val / 86400);',
        rootCause: '32-bit bitwise truncation overflow',
        expectedContract: 'Use Math.trunc',
        fingerprint: params.receipt.findingFingerprint,
        source: params.sonarIssueUrl ? 'sonarcloud' : 'local_static',
        sonarIssueKey: params.sonarIssueUrl ? 'ISSUE_KEY_1' : undefined,
        relatedSonarIssueKeys: params.sonarIssueUrl ? ['K2', 'K3'] : undefined,
        sonarIssueUrl: params.sonarIssueUrl,
        targetTestFile: 'src/lib/format.test.ts',
      },
      publicTestCoverage: [
        {
          testFile: 'src/lib/format.test.ts',
          importsTarget: true,
          matchedSymbols: ['parseTime'],
          describeBlocks: ['parseTime'],
          testCases: [{ name: 'handles values', line: 10, mentionsTargetSymbol: true }],
        },
      ],
    },
    evidence,
    repair: {
      succeeded: true,
      baseCommit: params.receipt.baseCommit,
      headCommit: params.receipt.headCommit,
      branchName: `nightwatch/${params.runId}`,
      worktreeDir: '/fake/worktree',
      patchSha256: params.receipt.patchSha256,
      diffStat:
        params.diffStat ??
        ' src/lib/format.ts | 10 +++++-----\n 1 file changed, 5 insertions(+), 5 deletions(-)',
      attempts: [],
      totalCostUsd: 0.04,
      protectedTestsAudit: params.replay.protectedTestsAudit,
    },
    replay: params.replay,
    replayHistory: [params.replay],
    sonar: params.receipt.sonarGate,
    prCandidate: {
      idempotencyKey: params.receipt.prIdempotencyKey,
      runId: params.runId,
      findingId: params.receipt.findingId,
      baseCommit: params.receipt.baseCommit,
      headCommit: params.receipt.headCommit,
      branchName: `nightwatch/${params.runId}`,
      prState: params.receipt.prState,
      sonarStatus: params.receipt.sonarGate.status,
      title: params.title ?? 'Fix parseTime overflow',
      bodyMarkdown: 'body',
      createdNew: true,
      publishMode: params.prPublishMode ?? 'github_draft_pr',
      prNumber: params.prNumber === undefined ? 42 : params.prNumber,
      prUrl:
        params.prUrl === undefined
          ? 'https://github.com/local-fake/test-repo/pull/42'
          : params.prUrl,
      repoFullName: params.repoFullName === undefined ? 'local-fake/test-repo' : params.repoFullName,
      reconciled: false,
      createdAt: '2026-12-21T17:52:08.000Z',
    },
    receipt: params.receipt,
    omegaCheckpoints: [],
  };

  fs.writeFileSync(path.join(reportsDir, 'report.json'), JSON.stringify(reportData, null, 2));
}

describe('Morning Report builder, priority ordering, and real/missing data handling', () => {
  it('shows missing data explicitly when state dir is empty (never fabricates)', async () => {
    const emptyDir = makeTempDir('nw-empty-');
    const report = await buildMorningReport({ stateDir: emptyDir });

    expect(report.shiftSummary.shiftWindow.startedAt).toBeNull();
    expect(report.shiftSummary.shiftWindow.endedAt).toBeNull();
    expect(report.shiftSummary.scout.available).toBe(false);
    expect(report.shiftSummary.scout.totalOpenIssues).toBeNull();
    expect(report.shiftSummary.spend.totalCapUsd).toBeNull();
    expect(report.shiftSummary.spend.capSource).toBe('missing');
    expect(report.shiftSummary.counts.attemptedRuns).toBe(0);
    expect(report.shiftSummary.counts.verifiedRuns).toBe(0);
    expect(report.shiftSummary.counts.failedOrIncompleteRuns).toBe(0);
    expect(report.shiftSummary.counts.failureEventsCount).toBe(0);
    expect(report.shiftSummary.spend.unsettledReservationCount).toBe(0);
    expect(report.decisionQueue).toHaveLength(0);
    expect(report.rejectedAttempts).toHaveLength(0);

    const html = renderMorningReportHtml(report, { mode: 'static' });
    expect(html).toContain('<h2>Shift Summary</h2>');
    expect(html).not.toContain('Overnight Shift Summary');
    expect(html).toContain('Missing (no runs recorded)');
    expect(html).toContain('No verified repair candidates in the decision queue yet.');
  });

  it('aggregates real shift evidence, ranks ready candidates first, and captures all genuine failure causes', async () => {
    const primaryDir = makeTempDir('nw-primary-');
    const recoveryDir = makeTempDir('nw-recovery-');
    const scoutFile = path.join(primaryDir, 'scout-ranking.json');

    fs.writeFileSync(
      scoutFile,
      JSON.stringify({
        hostUrl: 'https://sonarcloud.io',
        projectKey: 'local-fake_test-repo',
        branch: 'master',
        analyzedBranchSha: '1111111111111111111111111111111111111111',
        fetchedAt: '2026-12-21T20:01:09.000Z',
        totalOpenIssues: 153,
        replayableIssuesCount: 34,
        skippedIssuesCount: 119,
        skipReasonBreakdown: {
          security_or_hotspot: 20,
          sensitive_file: 3,
          non_source_or_script: 22,
          unsupported_rule: 41,
          missing_public_test: 33,
        },
      }),
    );

    const ledger1 = new NightwatchLedgerStore(path.join(primaryDir, 'nightwatch-ledger.sqlite'));
    const readyReceipt = makeSignedReceipt({
      runId: 'run-ready-pr',
      receiptId: 'rcpt_ready_001',
      headCommit: '99498970a9615b66c5d9fa97e42b62176534a655',
      prIdempotencyKey: 'idem_ready_001',
      issuedAt: '2026-12-21T17:53:12.000Z',
    });
    const localReceipt = makeSignedReceipt({
      runId: 'run-local-draft',
      receiptId: 'rcpt_local_002',
      findingId: 'UMAMI-DATE-001',
      headCommit: 'cf899ee021d3cbfa1ed3c5dd998d9e8397ccd712',
      prIdempotencyKey: 'idem_local_002',
      issuedAt: '2026-12-21T15:47:10.000Z',
      sonarGate: {
        status: 'unavailable',
        graphAvailable: false,
        commitBound: false,
        expectedHeadCommit: 'cf899ee021d3cbfa1ed3c5dd998d9e8397ccd712',
        analyzedCommitSha: null,
        hostUrl: null,
        projectKey: null,
        pullRequestKey: null,
        qualityGateStatus: null,
        reason: 'Sonar config missing',
        recommendedPrState: 'draft',
        checkedAt: '2026-12-21T15:47:10.000Z',
      },
    });

    ledger1.saveReceipt(readyReceipt);
    ledger1.saveReceipt(localReceipt);
    ledger1.stagePrCandidateIdempotent({
      idempotencyKey: readyReceipt.prIdempotencyKey,
      runId: readyReceipt.runId,
      findingId: readyReceipt.findingId,
      baseCommit: readyReceipt.baseCommit,
      headCommit: readyReceipt.headCommit,
      branchName: 'nightwatch/run-ready-pr',
      prState: 'draft',
      sonarStatus: 'passed',
      title: 'Fix parseTime overflow',
      bodyMarkdown: 'body',
      publishMode: 'github_draft_pr',
      prNumber: 42,
      prUrl: 'https://github.com/local-fake/test-repo/pull/42',
      repoFullName: 'local-fake/test-repo',
    });
    ledger1.stagePrCandidateIdempotent({
      idempotencyKey: localReceipt.prIdempotencyKey,
      runId: localReceipt.runId,
      findingId: localReceipt.findingId,
      baseCommit: localReceipt.baseCommit,
      headCommit: localReceipt.headCommit,
      branchName: 'nightwatch/run-local-draft',
      prState: 'draft',
      sonarStatus: 'unavailable',
      title: 'Fix date offset',
      bodyMarkdown: 'body',
      publishMode: 'local_staged',
    });

    const replayReady = makeReplay({
      runId: readyReceipt.runId,
      replayId: 'rpl_ready_1',
      baseCommit: readyReceipt.baseCommit,
      headCommit: readyReceipt.headCommit,
    });
    const replayFailed = makeReplay({
      runId: readyReceipt.runId,
      replayId: 'rpl_failed_0',
      baseCommit: readyReceipt.baseCommit,
      headCommit: readyReceipt.headCommit,
      verdict: 'unfixed',
      executedAt: '2026-12-21T17:50:25.000Z',
    });
    const replayLocal = makeReplay({
      runId: localReceipt.runId,
      replayId: 'rpl_local_1',
      baseCommit: localReceipt.baseCommit,
      headCommit: localReceipt.headCommit,
      executedAt: '2026-12-21T15:47:09.000Z',
    });
    ledger1.recordReplay(replayFailed);
    ledger1.recordReplay(replayReady);
    ledger1.recordReplay(replayLocal);

    // Spend reservations & failed attempts
    const r1 = ledger1.reservePrelaunchSpend({
      runId: 'run-perm-fail',
      attemptIndex: 1,
      reserveUsd: 0.4,
      maxBudgetUsd: 1.0,
      maxAttempts: 2,
    });
    ledger1.settleSpendReservation(r1.reservationId, 0.11, 'failed');
    ledger1.recordRepairAttempt('run-perm-fail', {
      attemptIndex: 1,
      reservationId: r1.reservationId,
      tirionSessionId: 'sess_perm_1',
      status: 'failed',
      exitCode: 1,
      durationMs: 4000,
      usage: {
        inputTokens: 1000,
        outputTokens: 200,
        estimatedUsd: 0.11,
        estimatedUsdMicros: 110000,
        modelSteps: 6,
        toolCalls: 3,
        provider: 'claude_code',
        model: 'claude-haiku',
        sandboxDegraded: false,
        approvalBypass: false,
      },
      worktreeHead: null,
      changedFiles: [],
      errorSummary: 'non-interactive prompt requested permission (fail_on_ask)',
      resultJsonPath: null,
      startedAt: '2026-12-21T15:40:59.000Z',
      endedAt: '2026-12-21T15:42:14.000Z',
    });

    const r2 = ledger1.reservePrelaunchSpend({
      runId: 'run-diff-fail',
      attemptIndex: 1,
      reserveUsd: 0.35,
      maxBudgetUsd: 1.0,
      maxAttempts: 2,
    });
    ledger1.settleSpendReservation(r2.reservationId, 0.09, 'failed');
    ledger1.recordRepairAttempt('run-diff-fail', {
      attemptIndex: 1,
      reservationId: r2.reservationId,
      tirionSessionId: 'sess_diff_1',
      status: 'aborted',
      exitCode: 0,
      durationMs: 5000,
      usage: {
        inputTokens: 900,
        outputTokens: 300,
        estimatedUsd: 0.09,
        estimatedUsdMicros: 90000,
        modelSteps: 8,
        toolCalls: 4,
        provider: 'claude_code',
        model: 'claude-haiku',
        sandboxDegraded: false,
        approvalBypass: false,
      },
      worktreeHead: null,
      changedFiles: ['src/lib/date.ts'],
      errorSummary: 'Repair exceeds diff policy (>150 lines)',
      resultJsonPath: null,
      startedAt: '2026-12-21T15:43:06.000Z',
      endedAt: '2026-12-21T15:44:27.000Z',
    });

    // Step-limit Tirion attempt
    const r3 = ledger1.reservePrelaunchSpend({
      runId: 'run-step-limit',
      attemptIndex: 1,
      reserveUsd: 0.35,
      maxBudgetUsd: 1.0,
      maxAttempts: 2,
    });
    ledger1.settleSpendReservation(r3.reservationId, 0.1, 'settled');
    ledger1.recordRepairAttempt('run-step-limit', {
      attemptIndex: 1,
      reservationId: r3.reservationId,
      tirionSessionId: 'sess_step_1',
      status: 'succeeded',
      exitCode: 1,
      durationMs: 6000,
      usage: {
        inputTokens: 1200,
        outputTokens: 400,
        estimatedUsd: 0.1,
        estimatedUsdMicros: 100000,
        modelSteps: 10,
        toolCalls: 5,
        provider: 'claude_code',
        model: 'claude-haiku',
        sandboxDegraded: false,
        approvalBypass: false,
      },
      worktreeHead: 'fcf1206cf2afbc2673a685d0418427eec81b3bc8',
      changedFiles: ['src/lib/date.ts'],
      errorSummary: null,
      resultJsonPath: null,
      startedAt: '2026-12-21T15:37:50.000Z',
      endedAt: '2026-12-21T15:39:04.000Z',
    });
    fs.mkdirSync(path.join(primaryDir, 'tirion-results'), { recursive: true });
    fs.writeFileSync(
      path.join(primaryDir, 'tirion-results', 'run-step-limit-attempt-1.json'),
      JSON.stringify({
        exit_code: 1,
        exit_classification: 'incomplete',
        outcome: { status: 'incomplete', reason: 'step_limit' },
        incomplete: { reason: 'step_limit' },
        model_steps: 10,
      }),
    );

    // Unsettled interrupted reservation
    ledger1.reservePrelaunchSpend({
      runId: 'run-interrupted',
      attemptIndex: 1,
      reserveUsd: 0.35,
      maxBudgetUsd: 1.0,
      maxAttempts: 2,
    });
    ledger1.close();

    seedReportJson(primaryDir, {
      runId: readyReceipt.runId,
      receipt: readyReceipt,
      replay: replayReady,
      sonarIssueUrl: 'https://sonarcloud.io/project/issues?id=local-fake_test-repo&open=ISSUE_KEY_1',
      withMinimization: true,
    });
    seedReportJson(primaryDir, {
      runId: localReceipt.runId,
      receipt: localReceipt,
      replay: replayLocal,
      ruleId: 'ts-strict-null-arithmetic/optional-num-nan',
      file: 'src/lib/date.ts',
      line: 296,
      symbol: 'getOffsetDateRange',
      title: 'Guard optional num against NaN',
      withMinimization: false,
      prPublishMode: 'local_staged',
      prNumber: null,
      prUrl: null,
      repoFullName: null,
    });

    // Seed crash-recovery state dir with duplicate runId to verify collision-free candidateKey + recovery count
    const omegaRec = await OmegaCheckpointEngine.open(recoveryDir);
    try {
      const { record } = await omegaRec.ensureRun('run-ready-pr', '/fake/repo', { maxBudgetUsd: 1.5 });
      await claimRun(omegaRec, record.id, 'worker-1');
      await claimRun(omegaRec, record.id, 'worker-2');
    } finally {
      omegaRec.close();
    }

    const ledger2 = new NightwatchLedgerStore(path.join(recoveryDir, 'nightwatch-ledger.sqlite'));
    const recReceipt = makeSignedReceipt({
      runId: 'run-ready-pr',
      receiptId: 'rcpt_rec_003',
      headCommit: 'e32db21002085831306cb038015775e371a68c32',
      prIdempotencyKey: 'idem_ready_001',
      issuedAt: '2026-12-21T18:02:00.000Z',
      sonarGate: {
        status: 'unavailable',
        graphAvailable: true,
        commitBound: false,
        expectedHeadCommit: 'e32db21002085831306cb038015775e371a68c32',
        analyzedCommitSha: '99498970a9615b66c5d9fa97e42b62176534a655',
        hostUrl: 'https://sonarcloud.io',
        projectKey: 'local-fake_test-repo',
        pullRequestKey: '42',
        qualityGateStatus: 'OK',
        newIssuesCount: 0,
        reason: 'Sonar analysis not bound to e32db210',
        recommendedPrState: 'draft',
        checkedAt: '2026-12-21T18:01:59.000Z',
      },
    });
    ledger2.saveReceipt(recReceipt);
    ledger2.close();

    const report = await buildMorningReport({
      stateDir: primaryDir,
      extraStateDirs: [recoveryDir],
      scoutRankingPath: scoutFile,
    });

    expect(report.shiftSummary.scout.available).toBe(true);
    expect(report.shiftSummary.scout.totalOpenIssues).toBe(153);
    expect(report.shiftSummary.scout.replayableIssues).toBe(34);
    expect(report.shiftSummary.scout.skippedIssues).toBe(119);
    expect(report.shiftSummary.recoveries.crashRecoveryCount).toBe(1);
    expect(report.shiftSummary.recoveries.crashRecoveryCount + report.shiftSummary.recoveries.requeueCount).toBe(
      report.shiftSummary.recoveries.totalCount,
    );
    expect(report.shiftSummary.spend.totalSettledUsd).toBeCloseTo(0.3, 4);
    expect(report.shiftSummary.spend.activeUnsettledUsd).toBeCloseTo(0.35, 4);
    expect(report.shiftSummary.spend.unsettledReservationCount).toBe(1);

    // Internal consistency of run-level and queue-level counts (no mixed units)
    const { counts } = report.shiftSummary;
    expect(counts.attemptedRuns).toBe(7);
    expect(counts.verifiedRuns).toBe(3);
    expect(counts.failedOrIncompleteRuns).toBe(4);
    expect(counts.verifiedRuns + counts.failedOrIncompleteRuns).toBe(counts.attemptedRuns);
    expect(counts.verifiedCandidates).toBe(counts.verifiedRuns);
    expect(
      counts.readyForApproval +
        counts.needsReviewOrBlocked +
        counts.humanApproved +
        counts.humanRejected,
    ).toBe(report.decisionQueue.length);
    expect(counts.failureEventsCount).toBe(report.rejectedAttempts.length);
    expect(counts.failureEventsCount).toBe(5);

    const renderedHtml = renderMorningReportHtml(report, { mode: 'static' });
    expect(renderedHtml).toContain('<h2>Shift Summary</h2>');
    expect(renderedHtml).not.toContain('Overnight Shift Summary');
    expect(renderedHtml).toContain('Aggregated from 2 state dirs');
    expect(renderedHtml).toContain('7 runs');
    expect(renderedHtml).toContain('3 verified · 4 failed/incomplete');
    expect(renderedHtml).toContain('1 ready of 3');
    expect(renderedHtml).not.toContain('overflow-x: hidden');

    // Decision queue ordering: ready candidate MUST be rank #1
    expect(report.decisionQueue).toHaveLength(3);
    expect(report.decisionQueue[0].priorityRank).toBe(1);
    expect(report.decisionQueue[0].priorityBucket).toBe('action_needed');
    expect(report.decisionQueue[0].receipt.receiptId).toBe('rcpt_ready_001');
    expect(report.decisionQueue[0].minimization.minimalInput).toBe('2147483648');
    expect(report.decisionQueue[0].minimization.boundaryNeighbor).toBe('2147483647');
    expect(report.decisionQueue[0].diffSize.totalChangedLines).toBe(10);
    expect(report.decisionQueue[0].publicTests.parsedPassedCount).toBe(12);

    // Local draft has missing minimization explicitly
    const localCard = report.decisionQueue.find((c) => c.runId === 'run-local-draft')!;
    expect(localCard.minimization.available).toBe(false);
    expect(localCard.approvalEligibility.canApprove).toBe(false);

    // Recovered unbound sibling is marked superseded
    const recCard = report.decisionQueue.find((c) => c.receipt.receiptId === 'rcpt_rec_003')!;
    expect(recCard.supersededByRunId).toBe('run-ready-pr');
    expect(recCard.candidateKey).not.toBe(report.decisionQueue[0].candidateKey);

    // All genuine failure categories captured
    const categories = new Set(report.rejectedAttempts.map((e) => e.category));
    expect(categories.has('permission_blocked')).toBe(true);
    expect(categories.has('diff_policy_rejected')).toBe(true);
    expect(categories.has('step_limit')).toBe(true);
    expect(categories.has('interrupted_crash')).toBe(true);
    expect(categories.has('replay_failed')).toBe(true);
  });

  it('keeps run counts internally consistent when verified runs also have recovered/intermediate failure events', async () => {
    const stateA = makeTempDir('nw-consist-a-');
    const stateB = makeTempDir('nw-consist-b-');

    const ledgerA = new NightwatchLedgerStore(path.join(stateA, 'nightwatch-ledger.sqlite'));
    const verifiedReceipt = makeSignedReceipt({
      runId: 'run-verified-after-retry',
      receiptId: 'rcpt_retry_ok_1',
    });
    ledgerA.saveReceipt(verifiedReceipt);
    // Two failed replays before final fixed replay on the SAME run
    ledgerA.recordReplay(
      makeReplay({
        runId: verifiedReceipt.runId,
        replayId: 'rpl_fail_1',
        baseCommit: verifiedReceipt.baseCommit,
        headCommit: verifiedReceipt.headCommit,
        verdict: 'unfixed',
        executedAt: '2026-12-21T17:00:00.000Z',
      }),
    );
    ledgerA.recordReplay(
      makeReplay({
        runId: verifiedReceipt.runId,
        replayId: 'rpl_fail_2',
        baseCommit: verifiedReceipt.baseCommit,
        headCommit: verifiedReceipt.headCommit,
        verdict: 'unfixed',
        executedAt: '2026-12-21T17:01:00.000Z',
      }),
    );
    ledgerA.recordReplay(
      makeReplay({
        runId: verifiedReceipt.runId,
        replayId: 'rpl_pass_3',
        baseCommit: verifiedReceipt.baseCommit,
        headCommit: verifiedReceipt.headCommit,
        verdict: 'fixed',
        executedAt: '2026-12-21T17:02:00.000Z',
      }),
    );
    // Plus a crashed reservation on attempt 1 before attempt 2 succeeded
    ledgerA.reservePrelaunchSpend({
      runId: verifiedReceipt.runId,
      attemptIndex: 1,
      reserveUsd: 0.5,
      maxBudgetUsd: 1.0,
      maxAttempts: 2,
    });
    ledgerA.close();

    const ledgerB = new NightwatchLedgerStore(path.join(stateB, 'nightwatch-ledger.sqlite'));
    // One truly failed run with no receipt
    const resFail = ledgerB.reservePrelaunchSpend({
      runId: 'run-terminal-fail',
      attemptIndex: 1,
      reserveUsd: 0.4,
      maxBudgetUsd: 1.0,
      maxAttempts: 2,
    });
    ledgerB.settleSpendReservation(resFail.reservationId, 0.12, 'failed');
    ledgerB.recordRepairAttempt('run-terminal-fail', {
      attemptIndex: 1,
      reservationId: resFail.reservationId,
      tirionSessionId: 'sess_term_1',
      status: 'failed',
      exitCode: 1,
      durationMs: 2500,
      usage: null,
      worktreeHead: null,
      changedFiles: [],
      errorSummary: 'Repair failed cleanly',
      resultJsonPath: null,
      startedAt: '2026-12-21T17:05:00.000Z',
      endedAt: '2026-12-21T17:05:02.000Z',
    });
    ledgerB.close();

    const report = await buildMorningReport({
      stateDir: stateA,
      extraStateDirs: [stateB],
    });

    // 2 distinct runs total: 1 verified + 1 failed/incomplete = 2 (even though there are 4 failure events!)
    const { counts } = report.shiftSummary;
    expect(counts.attemptedRuns).toBe(2);
    expect(counts.verifiedRuns).toBe(1);
    expect(counts.failedOrIncompleteRuns).toBe(1);
    expect(counts.verifiedRuns + counts.failedOrIncompleteRuns).toBe(counts.attemptedRuns);
    expect(counts.failureEventsCount).toBe(4);
    expect(counts.failureEventsCount).toBe(report.rejectedAttempts.length);
    expect(
      counts.readyForApproval +
        counts.needsReviewOrBlocked +
        counts.humanApproved +
        counts.humanRejected,
    ).toBe(report.decisionQueue.length);

    const html = renderMorningReportHtml(report, { mode: 'static' });
    expect(html).toContain('2 runs');
    expect(html).toContain('1 verified · 1 failed/incomplete');
    expect(html).toContain('Failure &amp; Rejection Events (4)');
  });

  it('parses diffStat summaries cleanly', () => {
    expect(parseDiffStatSummary(null).available).toBe(false);
    const parsed = parseDiffStatSummary(
      ' src/lib/format.ts | 10 +++++-----\n 1 file changed, 5 insertions(+), 5 deletions(-)',
    );
    expect(parsed.available).toBe(true);
    expect(parsed.filesChanged).toBe(1);
    expect(parsed.insertions).toBe(5);
    expect(parsed.deletions).toBe(5);
    expect(parsed.totalChangedLines).toBe(10);
  });
});

describe('Morning Report actions: stale-receipt Approve refusal, fake-target Approve, and Reject audit', () => {
  function setupFakeTargetState(): { stateDir: string; receipt: CommitBoundReceipt } {
    const stateDir = makeTempDir('nw-action-');
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    const receipt = makeSignedReceipt({
      runId: 'fake-approve-run',
      receiptId: 'rcpt_fake_approve_1',
      headCommit: '99498970a9615b66c5d9fa97e42b62176534a655',
      prIdempotencyKey: 'idem_fake_approve_1',
    });
    ledger.saveReceipt(receipt);
    ledger.stagePrCandidateIdempotent({
      idempotencyKey: receipt.prIdempotencyKey,
      runId: receipt.runId,
      findingId: receipt.findingId,
      baseCommit: receipt.baseCommit,
      headCommit: receipt.headCommit,
      branchName: 'nightwatch/fake-approve-run',
      prState: 'draft',
      sonarStatus: 'passed',
      title: '[FAKE TEST TARGET] Fix parseTime overflow',
      bodyMarkdown: 'body',
      publishMode: 'github_draft_pr',
      prNumber: 42,
      prUrl: 'https://github.com/local-fake/test-repo/pull/42',
      repoFullName: 'local-fake/test-repo',
    });
    const replay = makeReplay({
      runId: receipt.runId,
      replayId: 'rpl_fake_1',
      baseCommit: receipt.baseCommit,
      headCommit: receipt.headCommit,
    });
    ledger.recordReplay(replay);
    ledger.close();
    seedReportJson(stateDir, {
      runId: receipt.runId,
      receipt,
      replay,
      sonarIssueUrl: 'https://sonarcloud.io/project/issues?id=local-fake_test-repo&open=ISSUE_1',
      withMinimization: true,
    });
    return { stateDir, receipt };
  }

  it('refuses Approve when explicit confirmation is missing', () => {
    const { stateDir } = setupFakeTargetState();
    const res = approveMorningCandidate({
      stateDir,
      runId: 'fake-approve-run',
      confirm: false,
      allowedRepos: FAKE_ALLOWED_REPOS,
    });
    expect(res.ok).toBe(false);
    expect(res.statusCode).toBe(400);
  });

  it('refuses Approve and writes audit entry when receipt is stale for PR live head SHA', () => {
    const { stateDir } = setupFakeTargetState();
    const promoteSpy = vi.fn();

    const res = approveMorningCandidate({
      stateDir,
      runId: 'fake-approve-run',
      confirm: true,
      allowedRepos: FAKE_ALLOWED_REPOS,
      prHeadFetcher: () => ({
        prNumber: 42,
        prUrl: 'https://github.com/local-fake/test-repo/pull/42',
        headRefOid: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
        isDraft: true,
        state: 'OPEN',
      }),
      promotePr: promoteSpy,
    });

    expect(res.ok).toBe(false);
    expect(res.statusCode).toBe(409);
    if (!res.ok) {
      expect(res.error).toContain('Stale receipt refused');
      expect(res.decision?.action).toBe('approve_refused');
      expect(res.decision?.observedRemoteHead).toBe('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef');
    }
    expect(promoteSpy).not.toHaveBeenCalled();

    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    try {
      const decisions = ledger.listHumanDecisions('fake-approve-run');
      expect(decisions).toHaveLength(1);
      expect(decisions[0].action).toBe('approve_refused');
      expect(ledger.listPrCandidates()[0].prState).toBe('draft');
    } finally {
      ledger.close();
    }
  });

  it('approves fake local target PR (marks ready, never merges) and audits in SQLite', () => {
    const { stateDir, receipt } = setupFakeTargetState();
    const ghCalls: string[][] = [];

    const res = approveMorningCandidate({
      stateDir,
      runId: 'fake-approve-run',
      confirm: true,
      expectedHeadCommit: receipt.headCommit,
      note: 'Verified against fake test target',
      allowedRepos: FAKE_ALLOWED_REPOS,
      prHeadFetcher: (p) =>
        fetchGitHubPrHeadState({
          ...p,
          ghRunner: (args) => {
            ghCalls.push(args);
            return JSON.stringify({
              number: 42,
              url: 'https://github.com/local-fake/test-repo/pull/42',
              isDraft: true,
              headRefOid: receipt.headCommit,
              state: 'OPEN',
            });
          },
        }),
      promotePr: (p) => {
        ghCalls.push(['pr', 'ready', String(p.prNumber), '--repo', p.repoFullName]);
        return { promoted: true, reason: 'Marked ready on fake target' };
      },
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.prState).toBe('ready');
      expect(res.prNumber).toBe(42);
      expect(res.decision.action).toBe('approved');
      expect(res.decision.observedRemoteHead).toBe(receipt.headCommit);
    }
    // Confirm gh pr ready was called and merge was NEVER called
    expect(ghCalls.some((c) => c[0] === 'pr' && c[1] === 'ready')).toBe(true);
    expect(ghCalls.some((c) => c.includes('merge'))).toBe(false);

    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    try {
      expect(ledger.listPrCandidates()[0].prState).toBe('ready');
      const decisions = ledger.listHumanDecisions('fake-approve-run');
      expect(decisions).toHaveLength(1);
      expect(decisions[0].action).toBe('approved');
      expect(decisions[0].reason).toContain('Verified against fake test target');
    } finally {
      ledger.close();
    }
  });

  it('records Reject reason in SQLite audit ledger and keeps PR in draft', async () => {
    const { stateDir } = setupFakeTargetState();

    const blankRes = rejectMorningCandidate({
      stateDir,
      runId: 'fake-approve-run',
      reason: '   ',
    });
    expect(blankRes.ok).toBe(false);
    expect(blankRes.statusCode).toBe(400);

    const okRes = rejectMorningCandidate({
      stateDir,
      runId: 'fake-approve-run',
      reason: 'Need extra edge-case test for negative infinity before promoting',
      actor: 'reviewer-alice',
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.prState).toBe('draft');
      expect(okRes.decision.action).toBe('rejected');
      expect(okRes.decision.actor).toBe('reviewer-alice');
    }

    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    try {
      expect(ledger.listPrCandidates()[0].prState).toBe('draft');
      const decisions = ledger.listHumanDecisions('fake-approve-run');
      expect(decisions).toHaveLength(1);
      expect(decisions[0].reason).toBe('Need extra edge-case test for negative infinity before promoting');
    } finally {
      ledger.close();
    }

    const report = await buildMorningReport({ stateDir });
    expect(report.decisionQueue[0].priorityBucket).toBe('decided');
    expect(report.decisionQueue[0].latestDecision?.action).toBe('rejected');
    expect(report.rejectedAttempts.some((r) => r.category === 'human_rejected')).toBe(true);
  });
});

describe('HTML escaping, URL sanitization, secret redaction, and HTTP CSRF/same-origin protection', () => {
  it('escapes XSS payloads, blocks javascript: URLs, redacts secrets, and exports self-contained HTML', async () => {
    expect(escapeHtml('<script>alert("x")</script>&\'')).toBe(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;',
    );
    expect(sanitizeExternalUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeExternalUrl('data:text/html,<script>1</script>')).toBeNull();
    expect(sanitizeExternalUrl('https://github.com/solnikhil/umami/pull/1')).toBe(
      'https://github.com/solnikhil/umami/pull/1',
    );

    const stateDir = makeTempDir('nw-xss-');
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    const receipt = makeSignedReceipt({
      runId: 'xss-test-run',
      receiptId: 'rcpt_xss_1',
    });
    ledger.saveReceipt(receipt);
    ledger.stagePrCandidateIdempotent({
      idempotencyKey: receipt.prIdempotencyKey,
      runId: receipt.runId,
      findingId: receipt.findingId,
      baseCommit: receipt.baseCommit,
      headCommit: receipt.headCommit,
      branchName: 'nightwatch/xss-test-run',
      prState: 'draft',
      sonarStatus: 'passed',
      title: '"><script>alert(1)</script>',
      bodyMarkdown: 'body',
      publishMode: 'github_draft_pr',
      prNumber: 7,
      prUrl: 'javascript:alert(99)',
      repoFullName: 'local-fake/test-repo',
    });
    ledger.recordHumanDecision({
      runId: receipt.runId,
      receiptId: receipt.receiptId,
      prIdempotencyKey: receipt.prIdempotencyKey,
      action: 'rejected',
      reason: '<img src=x onerror=alert(2)> leaked token ghp_1234567890abcdefghij123456',
      headCommit: receipt.headCommit,
    });
    const replay = makeReplay({
      runId: receipt.runId,
      replayId: 'rpl_xss_1',
      baseCommit: receipt.baseCommit,
      headCommit: receipt.headCommit,
    });
    ledger.recordReplay(replay);
    ledger.close();

    seedReportJson(stateDir, {
      runId: receipt.runId,
      receipt,
      replay,
      title: '"><script>alert(1)</script>',
      symbol: 'fn<svg onload=alert(3)>',
      sonarIssueUrl: 'javascript:alert(4)',
      diffStat: 'secret squ_1234567890abcdefghij123456 | 1 +\n 1 file changed, 1 insertion(+)',
      prUrl: 'javascript:alert(99)',
      prNumber: 7,
    });

    const outPath = path.join(stateDir, 'out', 'morning.html');
    const jsonOutPath = path.join(stateDir, 'out', 'morning.json');
    const exported = await exportMorningReportArtifacts({
      stateDir,
      outPath,
      jsonOutPath,
    });

    const html = fs.readFileSync(exported.htmlPath, 'utf8');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<svg onload=');
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('ghp_1234567890abcdefghij123456');
    expect(html).not.toContain('squ_1234567890abcdefghij123456');
    expect(html).not.toContain('<meta name="nightwatch-csrf"');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('[REDACTED_SECRET]');
    expect(html).toContain('@media (min-width: 640px)');
    expect(html).toContain('@media (min-width: 1024px)');
    expect(fs.existsSync(exported.jsonPath!)).toBe(true);
    expect(exported.data.decisionQueue[0].stateDir).toBe('');
  });

  it('enforces CSRF token, JSON content-type, and same-origin headers on live Morning Report HTTP actions', async () => {
    const stateDir = makeTempDir('nw-http-');
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    const receipt = makeSignedReceipt({
      runId: 'http-fake-run',
      receiptId: 'rcpt_http_1',
    });
    ledger.saveReceipt(receipt);
    ledger.stagePrCandidateIdempotent({
      idempotencyKey: receipt.prIdempotencyKey,
      runId: receipt.runId,
      findingId: receipt.findingId,
      baseCommit: receipt.baseCommit,
      headCommit: receipt.headCommit,
      branchName: 'nightwatch/http-fake-run',
      prState: 'draft',
      sonarStatus: 'passed',
      title: '[FAKE TEST TARGET] HTTP test candidate',
      bodyMarkdown: 'body',
      publishMode: 'github_draft_pr',
      prNumber: 99,
      prUrl: 'https://github.com/local-fake/test-repo/pull/99',
      repoFullName: 'local-fake/test-repo',
    });
    const replay = makeReplay({
      runId: receipt.runId,
      replayId: 'rpl_http_1',
      baseCommit: receipt.baseCommit,
      headCommit: receipt.headCommit,
    });
    ledger.recordReplay(replay);
    ledger.close();
    seedReportJson(stateDir, {
      runId: receipt.runId,
      receipt,
      replay,
      prNumber: 99,
      prUrl: 'https://github.com/local-fake/test-repo/pull/99',
    });

    let remoteHead = 'stale00000000000000000000000000000000000';
    const srv = await startReportServer({
      stateDir,
      port: 0,
      allowedRepos: FAKE_ALLOWED_REPOS,
      prHeadFetcher: () => ({
        prNumber: 99,
        prUrl: 'https://github.com/local-fake/test-repo/pull/99',
        headRefOid: remoteHead,
        isDraft: true,
        state: 'OPEN',
      }),
      promotePr: () => ({ promoted: true, reason: 'Fake promoted' }),
    });

    try {
      const htmlResp = await fetch(`${srv.baseUrl}/`);
      expect(htmlResp.status).toBe(200);
      const html = await htmlResp.text();
      expect(html).toContain(`content="${srv.csrfToken}"`);
      expect(html).toContain('http-fake-run');

      const apiResp = await fetch(`${srv.baseUrl}/api/morning`);
      expect(apiResp.status).toBe(200);
      const apiData = (await apiResp.json()) as { csrfToken: string; report: { decisionQueue: unknown[] } };
      expect(apiData.csrfToken).toBe(srv.csrfToken);
      expect(apiData.report.decisionQueue).toHaveLength(1);

      // Missing CSRF token -> 403
      const noCsrf = await fetch(`${srv.baseUrl}/api/morning/reject/http-fake-run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'test' }),
      });
      expect(noCsrf.status).toBe(403);

      // Foreign Referer -> 403
      const foreignReferer = await fetch(`${srv.baseUrl}/api/morning/reject/http-fake-run`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Nightwatch-CSRF': srv.csrfToken,
          Referer: 'https://evil.example/csrf',
        },
        body: JSON.stringify({ reason: 'test' }),
      });
      expect(foreignReferer.status).toBe(403);

      // Non-JSON content-type -> 415
      const badCt = await fetch(`${srv.baseUrl}/api/morning/reject/http-fake-run`, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain',
          'X-Nightwatch-CSRF': srv.csrfToken,
        },
        body: 'reason=test',
      });
      expect(badCt.status).toBe(415);

      // Stale Approve via HTTP -> 409
      const staleApprove = await fetch(`${srv.baseUrl}/api/morning/approve/http-fake-run`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Nightwatch-CSRF': srv.csrfToken,
        },
        body: JSON.stringify({ confirm: true, expectedHeadCommit: receipt.headCommit }),
      });
      expect(staleApprove.status).toBe(409);

      // Reject via HTTP -> 200 & audited
      const rejectResp = await fetch(`${srv.baseUrl}/api/morning/reject/http-fake-run`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Nightwatch-CSRF': srv.csrfToken,
        },
        body: JSON.stringify({ reason: 'Holding for manual review' }),
      });
      expect(rejectResp.status).toBe(200);

      // Fresh Approve via HTTP against fake target -> 200
      remoteHead = receipt.headCommit;
      const freshApprove = await fetch(`${srv.baseUrl}/api/morning/approve/http-fake-run`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Nightwatch-CSRF': srv.csrfToken,
        },
        body: JSON.stringify({ confirm: true, expectedHeadCommit: receipt.headCommit }),
      });
      expect(freshApprove.status).toBe(200);
      const approveBody = (await freshApprove.json()) as { ok: boolean; prState: string };
      expect(approveBody.ok).toBe(true);
      expect(approveBody.prState).toBe('ready');
    } finally {
      await srv.close();
    }
  });
});
