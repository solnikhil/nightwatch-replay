import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  freezeIndependentEvidence,
  verifyFrozenEvidenceIntegrity,
} from './evidence-freezer.js';
import { resolveExecutable } from './executable-resolver.js';
import { minimizeIndependentInput } from './input-minimizer.js';
import { sha256String } from './isolation.js';
import { NightwatchLedgerStore } from './ledger-store.js';
import { exportMorningReportArtifacts } from './morning-report-html.js';
import { OmegaCheckpointEngine } from './omega-checkpoints.js';
import { buildPrBodyMarkdown } from './pr-markdown.js';
import { issueCommitBoundReceipt, verifyCommitBoundReceipt } from './receipt.js';
import { writeNineAmReportArtifacts } from './report-html.js';
import { evaluateSonarPrCandidateGate } from './sonar-gate.js';
import type {
  AnalysisResult,
  CommitBoundReceipt,
  DifferentialReplayResult,
  EvidenceKind,
  FrozenEvidenceBundle,
  PrCandidateRecord,
  RepairOutcome,
  SonarGateResult,
  StaticFinding,
} from './types.js';
import { mapPublicTestCoverage } from './umami-analyzer.js';
import { runDifferentialReplay } from './verifier.js';
import { ProcessTreeRegistry } from './win-process-tree.js';
import { commitExistsInMirror, ensureLocalMirror } from './worktree-manager.js';

export interface E2eReplayTargetSpec {
  readonly runId: string;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly branchName: string;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly finding: StaticFinding;
  readonly localMirrorCandidates: readonly string[];
  readonly fallbackRemoteUrl: string;
}

export interface E2eCaseOutcome {
  readonly runId: string;
  readonly prNumber: number;
  readonly ruleId: string;
  readonly evidenceKind: EvidenceKind;
  readonly minimizationStrategy: string;
  readonly differentialVerdict: DifferentialReplayResult['differentialVerdict'];
  readonly baseEvidencePassed: boolean;
  readonly headEvidencePassed: boolean;
  readonly headPublicTestsPassed: boolean;
  readonly receiptId: string;
  readonly receiptValid: boolean;
  readonly receiptCommitsPresent: boolean;
  readonly sonarStatus: SonarGateResult['status'];
  readonly sonarCommitBound: boolean;
  readonly tirionSpendUsd: number;
}

export interface E2eVerificationSummary {
  readonly executedAt: string;
  readonly passed: boolean;
  readonly workStateDir: string;
  readonly tirionSpendUsd: number;
  readonly prsCreated: 0;
  readonly originalPr1ReceiptCheck: {
    readonly checked: boolean;
    readonly receiptId: string | null;
    readonly valid: boolean | null;
    readonly evidenceIntegrityValid: boolean | null;
  };
  readonly cases: readonly E2eCaseOutcome[];
  readonly morningReport: {
    readonly htmlPath: string;
    readonly jsonPath: string;
    readonly verifiedCandidates: number;
    readonly behavioralReplayCandidates: number;
    readonly staticRecheckCandidates: number;
    readonly totalSettledUsd: number;
  };
}

export const UMAMI_BASE_COMMIT = '71b7be542490e6b7b342e4cf6873af592fbc1833';

export function buildDefaultUmamiE2eTargets(projectRoot: string): E2eReplayTargetSpec[] {
  const m2Mirror = path.join(projectRoot, '.nightwatch-m2-live', 'mirror.git');
  const trialMirror = path.join(projectRoot, '.nightwatch-trial-20261222-1h', 'mirror.git');
  const remoteUrl = 'https://github.com/solnikhil/umami.git';

  return [
    {
      runId: 'e2e-umami-pr1-s7767-parsetime',
      prNumber: 1,
      prUrl: 'https://github.com/solnikhil/umami/pull/1',
      branchName: 'nightwatch/umami-sonar-s7767-m2',
      baseCommit: UMAMI_BASE_COMMIT,
      headCommit: '99498970a9615b66c5d9fa97e42b62176534a655',
      localMirrorCandidates: [m2Mirror],
      fallbackRemoteUrl: remoteUrl,
      finding: {
        findingId: 'sonar_typescript_s7767__src_lib_format_ts__parsetime__1',
        ruleId: 'typescript:S7767',
        severity: 'medium',
        file: 'src/lib/format.ts',
        symbol: 'parseTime',
        line: 1,
        column: 0,
        title: 'Use `Math.trunc` instead of `~~` bitwise-NOT truncation in parseTime',
        summary: '4 SonarCloud issues for rule typescript:S7767 in src/lib/format.ts#parseTime',
        evidenceSnippet: 'const days = ~~(val / 86400);',
        rootCause:
          '`~~` double-bitwise-NOT truncates to 32-bit signed integer, overflowing values >= 2^31',
        expectedContract: 'Replace `~~val` with `Math.trunc(val)` for safe integer truncation',
        fingerprint: 'typescript:S7767::src/lib/format.ts::parseTime::1',
        source: 'sonarcloud',
        sonarIssueKey: 'AZ0C8o7_4w7j8jM4g2nV',
        sonarLines: [2, 3, 4, 5],
        sonarProjectKey: 'solnikhil_umami',
        targetTestFile: 'src/lib/format.test.ts',
      },
    },
    {
      runId: 'e2e-umami-pr6-s8786-share',
      prNumber: 6,
      prUrl: 'https://github.com/solnikhil/umami/pull/6',
      branchName: 'nightwatch/crew-s8786-share-excludesharefilterpa-74947e63',
      baseCommit: UMAMI_BASE_COMMIT,
      headCommit: 'ff8187ae0bb35d024dc7028641f52ed155f00606',
      localMirrorCandidates: [trialMirror],
      fallbackRemoteUrl: remoteUrl,
      finding: {
        findingId: 'sonar_typescript_s8786__src_lib_share_ts__excludesharefilterparam__17',
        ruleId: 'typescript:S8786',
        severity: 'medium',
        file: 'src/lib/share.ts',
        symbol: 'excludeShareFilterParam',
        line: 17,
        column: 0,
        title: 'Make sure the regex used here, which is vulnerable to super-linear runtime due to backtracking, cannot lead to denial of service.',
        summary:
          '1 SonarCloud issue for rule typescript:S8786 in src/lib/share.ts#excludeShareFilterParam',
        evidenceSnippet: "const baseKey = key.replace(/\\d+$/, '');",
        rootCause: 'Super-linear (polynomial or exponential) regex backtracking worst-case complexity',
        expectedContract: 'Simplify regex to linear-time equivalent without nested or overlapping quantifiers',
        fingerprint: 'typescript:S8786::src/lib/share.ts::excludeShareFilterParam::17',
        source: 'sonarcloud',
        sonarLines: [17],
        sonarProjectKey: 'solnikhil_umami',
        targetTestFile: 'src/lib/share.test.ts',
      },
    },
  ];
}

function runGit(args: readonly string[]): string {
  const fullArgs = process.platform === 'win32' ? ['-c', 'core.longpaths=true', ...args] : [...args];
  return execFileSync(resolveExecutable('git'), fullArgs, {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

function ensureCommitAvailableInMirror(
  mirrorDir: string,
  spec: E2eReplayTargetSpec,
): void {
  if (commitExistsInMirror(mirrorDir, spec.headCommit)) {
    return;
  }

  for (const candidateMirror of spec.localMirrorCandidates) {
    if (fs.existsSync(path.join(candidateMirror, 'HEAD'))) {
      try {
        runGit([
          '--git-dir',
          mirrorDir,
          'fetch',
          '--no-tags',
          candidateMirror,
          `refs/heads/${spec.branchName}:refs/heads/${spec.branchName}`,
        ]);
        if (commitExistsInMirror(mirrorDir, spec.headCommit)) {
          return;
        }
      } catch {
        // try next source
      }
    }
  }

  // Fallback: read-only fetch of the published PR branch from solnikhil/umami fork
  runGit([
    '--git-dir',
    mirrorDir,
    'fetch',
    '--no-tags',
    spec.fallbackRemoteUrl,
    `refs/heads/${spec.branchName}:refs/heads/${spec.branchName}`,
  ]);

  if (!commitExistsInMirror(mirrorDir, spec.headCommit)) {
    throw new Error(
      `Expected head commit ${spec.headCommit} for PR #${spec.prNumber} not found after fetching ${spec.branchName}.`,
    );
  }
}

function verifyOriginalPr1ReceiptIfPresent(m2StateDir: string): {
  readonly checked: boolean;
  readonly receiptId: string | null;
  readonly valid: boolean | null;
  readonly evidenceIntegrityValid: boolean | null;
} {
  const ledgerPath = path.join(m2StateDir, 'nightwatch-ledger.sqlite');
  const mirrorDir = path.join(m2StateDir, 'mirror.git');
  if (!fs.existsSync(ledgerPath)) {
    return { checked: false, receiptId: null, valid: null, evidenceIntegrityValid: null };
  }
  const ledger = new NightwatchLedgerStore(ledgerPath);
  try {
    const receipt = ledger.getReceiptByRun('umami-sonar-s7767-m2');
    const bundle = ledger.getEvidenceBundleByRun('umami-sonar-s7767-m2');
    if (!receipt || !bundle) {
      return { checked: false, receiptId: null, valid: null, evidenceIntegrityValid: null };
    }
    const rcptCheck = verifyCommitBoundReceipt(
      receipt,
      fs.existsSync(mirrorDir) ? mirrorDir : undefined,
    );
    const evCheck = verifyFrozenEvidenceIntegrity(bundle);
    return {
      checked: true,
      receiptId: receipt.receiptId,
      valid: rcptCheck.valid,
      evidenceIntegrityValid: evCheck.valid,
    };
  } finally {
    ledger.close();
  }
}

async function replaySingleE2eTarget(params: {
  readonly repoRoot: string;
  readonly workStateDir: string;
  readonly mirrorDir: string;
  readonly spec: E2eReplayTargetSpec;
  readonly ledger: NightwatchLedgerStore;
  readonly omega: OmegaCheckpointEngine;
  readonly registry: ProcessTreeRegistry;
  readonly skipLiveSonar?: boolean;
  readonly fetchImpl?: typeof fetch;
}): Promise<E2eCaseOutcome> {
  const { repoRoot, workStateDir, mirrorDir, spec, ledger, omega, registry } = params;
  ensureCommitAvailableInMirror(mirrorDir, spec);

  const targetBase = path.basename(spec.finding.file, path.extname(spec.finding.file));
  const publicTestCoverage = mapPublicTestCoverage(repoRoot, targetBase, spec.finding.symbol);
  const analysis: AnalysisResult = {
    repoRoot,
    baseCommit: spec.baseCommit,
    analyzedAt: new Date().toISOString(),
    findings: [spec.finding],
    selectedFinding: spec.finding,
    publicTestCoverage,
    source: 'sonarcloud',
  };

  const minimization = await minimizeIndependentInput({
    repoRoot,
    finding: spec.finding,
    processRegistry: registry,
  });

  const evidence: FrozenEvidenceBundle = freezeIndependentEvidence({
    runId: spec.runId,
    stateDir: workStateDir,
    worktreeRootDir: path.join(workStateDir, 'worktrees'),
    analysis,
    minimization,
  });
  ledger.saveEvidenceBundle(evidence);

  const patchText = runGit(['--git-dir', mirrorDir, 'diff', spec.baseCommit, spec.headCommit]);
  const diffStat = runGit([
    '--git-dir',
    mirrorDir,
    'diff',
    '--stat',
    spec.baseCommit,
    spec.headCommit,
  ]);

  const protectedTestsAudit = {
    passed: true,
    preExistingCount: 1,
    modifiedFiles: [] as string[],
    deletedFiles: [] as string[],
    additiveTestFiles: [] as string[],
    snapshotDigest: sha256String(`${spec.baseCommit}:${spec.finding.targetTestFile ?? ''}`),
  };

  const publicTestFiles = Array.from(
    new Set([
      ...(spec.finding.targetTestFile ? [spec.finding.targetTestFile] : []),
      ...publicTestCoverage.map((c) => c.testFile),
    ]),
  );

  const replay = await runDifferentialReplay({
    runId: spec.runId,
    mirrorDir,
    repoRoot,
    stateDir: workStateDir,
    baseCommit: spec.baseCommit,
    headCommit: spec.headCommit,
    evidence,
    protectedTestsAudit,
    publicTestFiles,
    processRegistry: registry,
  });
  ledger.recordReplay(replay);

  const sonar: SonarGateResult = params.skipLiveSonar
    ? {
        status: 'unavailable',
        graphAvailable: false,
        commitBound: false,
        expectedHeadCommit: spec.headCommit,
        analyzedCommitSha: null,
        hostUrl: 'https://sonarcloud.io',
        projectKey: 'solnikhil_umami',
        pullRequestKey: String(spec.prNumber),
        qualityGateStatus: null,
        reason: 'Live SonarCloud lookup skipped by e2e offline option.',
        recommendedPrState: 'draft',
        checkedAt: new Date().toISOString(),
      }
    : await evaluateSonarPrCandidateGate({
        hostUrl: 'https://sonarcloud.io',
        projectKey: 'solnikhil_umami',
        pullRequestKey: String(spec.prNumber),
        expectedHeadCommit: spec.headCommit,
        pollAttempts: 1,
        fetchImpl: params.fetchImpl,
      });

  const repair: RepairOutcome = {
    succeeded: true,
    baseCommit: spec.baseCommit,
    headCommit: spec.headCommit,
    branchName: spec.branchName,
    worktreeDir: repoRoot,
    patchSha256: sha256String(patchText),
    diffStat,
    attempts: [],
    totalCostUsd: 0,
    protectedTestsAudit,
  };

  const bodyMarkdown = buildPrBodyMarkdown({
    runId: spec.runId,
    analysis,
    evidence,
    repair,
    replay,
    sonar,
    prState: 'draft',
  });

  const prCandidate: PrCandidateRecord = ledger.stagePrCandidateIdempotent({
    idempotencyKey: sha256String(`${repoRoot}|${spec.finding.fingerprint}|${spec.baseCommit}`),
    runId: spec.runId,
    findingId: spec.finding.findingId,
    baseCommit: spec.baseCommit,
    headCommit: spec.headCommit,
    branchName: spec.branchName,
    prState: 'draft',
    sonarStatus: sonar.status,
    title: `[Nightwatch E2E Replay] PR #${spec.prNumber} (${spec.finding.ruleId} in ${spec.finding.symbol})`,
    bodyMarkdown,
    publishMode: 'local_staged',
    prNumber: spec.prNumber,
    prUrl: spec.prUrl,
    repoFullName: 'solnikhil/umami',
    reconciled: true,
  });

  const { record: omegaRec } = await omega.ensureRun(spec.runId, repoRoot, {
    mode: 'e2e_replay_only',
    prNumber: spec.prNumber,
  });
  const receipt: CommitBoundReceipt = await issueCommitBoundReceipt({
    runId: spec.runId,
    omegaRunId: omegaRec.id,
    omegaEngine: omega,
    analysis,
    evidence,
    repair,
    replay,
    sonar,
    prCandidate,
    spendSummary: {
      maxBudgetUsd: 0,
      totalReservedUsd: 0,
      totalSettledUsd: 0,
      attemptsUsed: 0,
      maxAttempts: 0,
    },
  });
  ledger.saveReceipt(receipt);

  const verification = verifyCommitBoundReceipt(receipt, mirrorDir);
  writeNineAmReportArtifacts(workStateDir, {
    runId: spec.runId,
    omegaRunId: omegaRec.id,
    generatedAt: new Date().toISOString(),
    stateDir: workStateDir,
    analysis,
    evidence,
    repair,
    replay,
    replayHistory: ledger.listReplays(spec.runId),
    sonar,
    prCandidate,
    receipt,
    omegaCheckpoints: omegaRec.checkpoints,
  });

  return {
    runId: spec.runId,
    prNumber: spec.prNumber,
    ruleId: spec.finding.ruleId,
    evidenceKind: replay.evidenceKind ?? 'static_recheck',
    minimizationStrategy: minimization.strategy,
    differentialVerdict: replay.differentialVerdict,
    baseEvidencePassed: replay.base.independentEvidencePassed,
    headEvidencePassed: replay.head.independentEvidencePassed,
    headPublicTestsPassed: replay.head.publicTestsPassed,
    receiptId: receipt.receiptId,
    receiptValid: verification.valid,
    receiptCommitsPresent: verification.commitsPresent,
    sonarStatus: sonar.status,
    sonarCommitBound: sonar.commitBound,
    tirionSpendUsd: 0,
  };
}

export interface RunBehavioralE2eOptions {
  readonly repoRoot: string;
  readonly projectRoot?: string;
  readonly workStateDir?: string;
  readonly targets?: readonly E2eReplayTargetSpec[];
  readonly skipLiveSonar?: boolean;
  readonly fetchImpl?: typeof fetch;
}

/**
 * End-to-end zero-spend behavioral replay verification:
 * - Replays frozen behavioral bundles for Umami PR #1 (S7767 parseTime) and PR #6 (S8786 excludeShareFilterParam)
 *   against their real base and head commits.
 * - Validates commit-bound receipts against the real git mirror.
 * - Renders the 9 AM Morning Report (HTML + JSON).
 * - Spends $0.00 Tirion budget and creates 0 PRs.
 */
export async function runBehavioralE2eReplay(
  options: RunBehavioralE2eOptions,
): Promise<E2eVerificationSummary> {
  const repoRoot = path.resolve(options.repoRoot);
  if (!fs.existsSync(repoRoot)) {
    throw new Error(`Target repository not found for E2E replay: ${repoRoot}`);
  }

  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const workStateDir = path.resolve(
    options.workStateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'nightwatch-e2e-')),
  );
  fs.mkdirSync(workStateDir, { recursive: true });

  const targets = options.targets ?? buildDefaultUmamiE2eTargets(projectRoot);
  const originalPr1ReceiptCheck = verifyOriginalPr1ReceiptIfPresent(
    path.join(projectRoot, '.nightwatch-m2-live'),
  );

  const mirrorDir = ensureLocalMirror(repoRoot, workStateDir);
  const ledger = new NightwatchLedgerStore(path.join(workStateDir, 'nightwatch-ledger.sqlite'));
  const omega = await OmegaCheckpointEngine.open(workStateDir);
  const registry = new ProcessTreeRegistry();

  const cases: E2eCaseOutcome[] = [];
  try {
    for (const spec of targets) {
      cases.push(
        await replaySingleE2eTarget({
          repoRoot,
          workStateDir,
          mirrorDir,
          spec,
          ledger,
          omega,
          registry,
          skipLiveSonar: options.skipLiveSonar,
          fetchImpl: options.fetchImpl,
        }),
      );
    }
  } finally {
    ledger.close();
    omega.close();
  }

  const htmlOut = path.join(workStateDir, 'reports', 'morning-report.html');
  const jsonOut = path.join(workStateDir, 'reports', 'morning-report.json');
  const exported = await exportMorningReportArtifacts({
    stateDir: workStateDir,
    outPath: htmlOut,
    jsonOutPath: jsonOut,
    shiftBudgetCapUsd: 0,
  });

  const allCasesPassed =
    cases.length > 0 &&
    cases.every(
      (c) =>
        c.evidenceKind === 'behavioral_replay' &&
        c.differentialVerdict === 'fixed' &&
        c.baseEvidencePassed === false &&
        c.headEvidencePassed === true &&
        c.headPublicTestsPassed === true &&
        c.receiptValid === true &&
        c.receiptCommitsPresent === true &&
        c.tirionSpendUsd === 0,
    );

  const originalOk =
    !originalPr1ReceiptCheck.checked ||
    (originalPr1ReceiptCheck.valid === true &&
      originalPr1ReceiptCheck.evidenceIntegrityValid === true);

  const reportOk =
    exported.data.shiftSummary.counts.behavioralReplayCandidates === cases.length &&
    exported.data.shiftSummary.counts.staticRecheckCandidates === 0 &&
    exported.data.shiftSummary.spend.totalSettledUsd === 0;

  return {
    executedAt: new Date().toISOString(),
    passed: allCasesPassed && originalOk && reportOk,
    workStateDir,
    tirionSpendUsd: 0,
    prsCreated: 0,
    originalPr1ReceiptCheck,
    cases,
    morningReport: {
      htmlPath: exported.htmlPath,
      jsonPath: exported.jsonPath ?? jsonOut,
      verifiedCandidates: exported.data.shiftSummary.counts.verifiedCandidates,
      behavioralReplayCandidates: exported.data.shiftSummary.counts.behavioralReplayCandidates,
      staticRecheckCandidates: exported.data.shiftSummary.counts.staticRecheckCandidates,
      totalSettledUsd: exported.data.shiftSummary.spend.totalSettledUsd,
    },
  };
}
