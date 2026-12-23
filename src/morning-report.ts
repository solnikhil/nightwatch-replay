import fs from 'node:fs';
import { describeInterrupted, restartEvidence } from './crew/restart-evidence.js';
import { buildMorningAttention, type MorningAttention, type ReviewNote } from './morning-attention.js';
import path from 'node:path';
import type { DurableRunRecord } from '@future-agi/omega-core';
import { inferLegacyEvidenceKind } from './evidence-freezer.js';
import {
  fetchGitHubPrHeadState,
  promoteGitHubDraftPrIfReady,
  type GitHubPrHeadState,
} from './github-publisher.js';
import { redactSecrets } from './isolation.js';
import { outcomeWord, publicOutcome, receiptPublicOutcome } from './crew/honest.js';
import type { CrewActivity } from './crew/roles/reporter.js';
import { readRunLogEvents, type RunLogEvent } from './crew/runlog.js';
import { SonarGateStore } from './crew/sonar-gates.js';
import { NightwatchLedgerStore } from './ledger-store.js';
import { OmegaCheckpointEngine } from './omega-checkpoints.js';
import { verifyCommitBoundReceipt } from './receipt.js';
import type { RecoveryProofVerification } from './recovery-proof.js';
import type { NineAmReportData } from './report-html.js';
import type {
  AdditiveTestProvenance,
  AnalysisResult,
  CommitBoundReceipt,
  DifferentialReplayResult,
  EvidenceKind,
  FlakyDiagnosisRecord,
  FrozenEvidenceBundle,
  HumanDecisionAuditRecord,
  MinimizationProvenance,
  MinimizationStatus,
  PrCandidateRecord,
  RepairAttemptRecord,
  RerunStatisticsEvidence,
  S8786ProbeMode,
  ShiftHeartbeatRecord,
  ShiftRunRecord,
  SonarFullRankingReport,
  SonarGateResult,
  SonarScoutReport,
  SpendReservation,
  TaskStateRecord,
  WorkLane,
} from './types.js';

import {
  loadMorningDriftAndTime,
  type MorningDriftSection,
  type MorningTimeAccounting,
  type MorningWatchFlaky,
} from './morning-drift.js';

export interface MorningReportBuildOptions {
  readonly stateDir: string;
  readonly extraStateDirs?: readonly string[];
  readonly scoutRankingPath?: string;
  readonly shiftBudgetCapUsd?: number;
  readonly generatedAt?: string;
  /** Explicit end timestamp (epoch ms) when called from the live crew reporter at shift end. */
  readonly crewEndedAtMs?: number;
  /** Crew reports use persisted receipts, without inspecting Git or opening the legacy workflow stores for writing. */
  readonly recordedOnly?: boolean;
  /** Notes added after the shift by a named reviewer. */
  readonly reviewNotes?: readonly ReviewNote[];
}

export interface RecoveryEventSummary {
  readonly runId: string;
  readonly stateLabel: string;
  readonly kind: 'crash_recovery' | 'requeue' | 'controller_restart';
  readonly reason: string;
  readonly timestamp: string;
}

export interface ShiftScoutSummary {
  readonly available: boolean;
  readonly sourceLabel: string | null;
  readonly projectKey: string | null;
  readonly branch: string | null;
  readonly analyzedBranchSha: string | null;
  readonly fetchedAt: string | null;
  readonly totalOpenIssues: number | null;
  readonly replayableIssues: number | null;
  readonly skippedIssues: number | null;
  readonly admittedJobs?: number | null;
  readonly scoutScansCompleted?: number | null;
  readonly skipReasonBreakdown: Readonly<Record<string, number>> | null;
}

export interface ShiftSchedulerSummary {
  readonly available: boolean;
  readonly shiftId: string | null;
  readonly status: string | null;
  readonly stopReason: string | null;
  readonly startedAt: string | null;
  readonly deadlineAt: string | null;
  readonly endedAt: string | null;
  readonly resumeCount: number;
  readonly heartbeat: {
    readonly lastHeartbeatAt: string | null;
    readonly phase: string | null;
    readonly pid: number | null;
    readonly activeRunId: string | null;
    readonly activeFindingId: string | null;
    readonly detail: string | null;
  };
  readonly pacing: {
    readonly budgetCapUsd: number | null;
    readonly perSessionCapUsd: number | null;
    readonly committedUsd: number | null;
    readonly remainingUsd: number | null;
    readonly pacedAllowanceUsd: number | null;
    readonly pacingWaitsCount: number;
    readonly totalPacingWaitMs: number;
    readonly providerCapCount: number;
    readonly lastProviderCapReason: string | null;
  };
  readonly quarantine: {
    readonly count: number;
    readonly items: readonly {
      readonly findingId: string;
      readonly ruleId: string;
      readonly file: string;
      readonly symbol: string;
      readonly failureCount: number;
      readonly reason: string | null;
      readonly quarantinedAt: string | null;
    }[];
  };
  readonly reusedExistingPrs: {
    readonly count: number;
    readonly items: readonly {
      readonly findingId: string;
      readonly prNumber: number | null;
      readonly prUrl: string | null;
      readonly branchName: string | null;
    }[];
  };
}

export interface ShiftSummary {
  /** False when no shift was recorded, so the window only spans the first and last record. */
  readonly isShift?: boolean;
  readonly shiftWindow: {
    readonly startedAt: string | null;
    readonly endedAt: string | null;
    readonly durationMs: number | null;
  };
  readonly repairWindow?: {
    readonly startedAt: string | null;
    readonly endedAt: string | null;
    readonly durationMs: number | null;
  };
  readonly scout: ShiftScoutSummary;
  readonly counts: {
    readonly attemptedRuns: number;
    readonly verifiedRuns: number;
    readonly failedOrIncompleteRuns: number;
    readonly verifiedCandidates: number;
    readonly behavioralReplayCandidates: number;
    readonly staticRecheckCandidates: number;
    readonly rerunStatisticsCandidates: number;
    readonly flakyDiagnosesCount: number;
    readonly readyForApproval: number;
    readonly needsReviewOrBlocked: number;
    readonly failureEventsCount: number;
    readonly humanApproved: number;
    readonly humanRejected: number;
  };
  readonly spend: {
    readonly totalSettledUsd: number;
    readonly totalReservedUsd: number;
    readonly activeUnsettledUsd: number;
    readonly totalCapUsd: number | null;
    readonly capSource: 'override' | 'run_caps_sum' | 'missing';
    readonly reservationCount: number;
    readonly unsettledReservationCount: number;
    readonly attemptCount: number;
  };
  readonly recoveries: {
    readonly totalCount: number;
    readonly crashRecoveryCount: number;
    readonly requeueCount: number;
    readonly controllerRestartCount?: number;
    /** Restarts whose interrupted work is known, from the run log or from the kill snapshots. */
    readonly explainedRestartCount?: number;
    readonly proofMode?: 'automated_taskkill' | 'manual_reboot' | null;
    readonly proofPassed?: boolean | null;
    readonly events: readonly RecoveryEventSummary[];
  };
  readonly scheduler?: ShiftSchedulerSummary;
  readonly stateSources: readonly string[];
}

export interface MorningCandidateCard {
  readonly candidateKey: string;
  readonly runId: string;
  readonly stateDir: string;
  readonly stateLabel: string;
  readonly priorityRank: number;
  readonly priorityBucket: 'action_needed' | 'review_or_blocked' | 'decided';
  readonly priorityReason: string;
  readonly evidenceKind: EvidenceKind;
  readonly workLane?: WorkLane | null;
  readonly isFixtureRepair?: boolean;
  readonly additiveTestProvenance?: AdditiveTestProvenance | null;
  readonly rerunStatistics?: RerunStatisticsEvidence | null;
  readonly supersededByRunId: string | null;
  readonly finding: {
    readonly findingId: string;
    readonly ruleId: string | null;
    readonly source: string | null;
    readonly file: string | null;
    readonly line: number | null;
    readonly symbol: string | null;
    readonly title: string | null;
    readonly severity: string | null;
    readonly sonarIssueKey: string | null;
    readonly relatedIssueCount: number;
    readonly sonarIssueUrl: string | null;
  };
  readonly minimization: {
    readonly available: boolean;
    readonly status: MinimizationStatus;
    readonly notApplicableReason: string | null;
    readonly probeMode: S8786ProbeMode | null;
    readonly strategy: string | null;
    readonly seedInput: string | null;
    readonly minimalInput: string | null;
    readonly boundaryNeighbor: string | null;
    readonly evaluationsCount: number | null;
    readonly pathConfirmed: boolean | null;
    readonly pathLinesHit: readonly number[];
    readonly baseObservedFailure: string | null;
  };
  readonly replay: {
    readonly available: boolean;
    readonly replayId: string | null;
    readonly executedAt: string | null;
    readonly historyCount: number;
    readonly verdict: string | null;
    readonly baseCommit: string | null;
    readonly headCommit: string | null;
    readonly baseEvidencePassed: boolean | null;
    readonly baseExitCode: number | null;
    readonly baseDurationMs: number | null;
    readonly headEvidencePassed: boolean | null;
    readonly headExitCode: number | null;
    readonly headDurationMs: number | null;
  };
  readonly publicTests: {
    readonly available: boolean;
    readonly passed: boolean | null;
    /** Tri-state; `passed` is true only for `pass`. Absent on cards built from old data. */
    readonly outcome?: 'pass' | 'fail' | 'not_run' | 'unknown' | null;
    readonly testFiles: readonly string[];
    readonly summaryExcerpt: string | null;
    readonly parsedPassedCount: number | null;
    readonly parsedFailedCount: number | null;
    readonly protectedPreserved: boolean | null;
    readonly preExistingCount: number | null;
    readonly additiveCount: number | null;
  };
  readonly sonarGate: {
    readonly status: string | null;
    readonly graphAvailable: boolean | null;
    readonly commitBound: boolean | null;
    readonly qualityGateStatus: string | null;
    readonly newIssuesCount: number | null;
    readonly expectedHeadCommit: string | null;
    readonly analyzedCommitSha: string | null;
    readonly pullRequestKey: string | null;
    readonly analysisDate: string | null;
    readonly reason: string | null;
  };
  readonly receipt: {
    readonly receiptId: string;
    readonly omegaProofReceiptId: string | null;
    readonly verifierVersion: string;
    readonly baseCommit: string;
    readonly headCommit: string;
    readonly evidenceSha256: string;
    readonly patchSha256: string;
    readonly receiptDigest: string;
    readonly issuedAt: string;
    readonly digestValid: boolean;
    readonly commitsPresent: boolean | null;
    readonly valid: boolean;
    readonly issues: readonly string[];
    readonly headMatchesSonar: boolean | null;
  };
  readonly diffSize: {
    readonly available: boolean;
    readonly filesChanged: number | null;
    readonly insertions: number | null;
    readonly deletions: number | null;
    readonly totalChangedLines: number | null;
    readonly diffStat: string | null;
  };
  readonly pr: {
    readonly available: boolean;
    readonly idempotencyKey: string | null;
    readonly publishMode: 'github_draft_pr' | 'local_staged' | null;
    readonly prState: 'draft' | 'ready' | null;
    readonly prNumber: number | null;
    readonly prUrl: string | null;
    readonly repoFullName: string | null;
    readonly branchName: string | null;
    readonly headCommit: string | null;
    readonly reconciled: boolean | null;
  };
  readonly spendUsd: number | null;
  readonly attemptsUsed: number | null;
  readonly approvalEligibility: {
    readonly canApprove: boolean;
    readonly blockers: readonly string[];
  };
  readonly latestDecision: HumanDecisionAuditRecord | null;
  readonly decisionHistory: readonly HumanDecisionAuditRecord[];
}

export type RejectedAttemptCategory =
  | 'permission_blocked'
  | 'diff_policy_rejected'
  | 'step_limit'
  | 'interrupted_crash'
  | 'replay_failed'
  | 'setup_blocked'
  | 'sonar_unbound'
  | 'human_rejected'
  | 'approve_refused'
  | 'other_failure';

export interface RejectedAttemptEntry {
  readonly id: string;
  readonly runId: string;
  readonly stateLabel: string;
  readonly findingId: string | null;
  readonly attemptIndex: number | null;
  readonly category: RejectedAttemptCategory;
  readonly categoryLabel: string;
  readonly status: string;
  readonly rootCause: string;
  readonly costUsd: number | null;
  readonly timestamp: string | null;
  readonly tirionSessionId: string | null;
  readonly modelSteps: number | null;
  readonly worktreeHead: string | null;
}

export interface MorningReportData {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly shiftSummary: ShiftSummary;
  readonly decisionQueue: readonly MorningCandidateCard[];
  readonly flakyDiagnoses: readonly FlakyDiagnosisRecord[];
  readonly rejectedAttempts: readonly RejectedAttemptEntry[];
  /** Present only when drift outcomes were recorded in the primary state directory. */
  readonly drift?: MorningDriftSection;
  /** Present only when the shift recorded its time accounting. */
  readonly timeAccounting?: MorningTimeAccounting;
  readonly watchFlaky?: MorningWatchFlaky;
  readonly crewActivity?: CrewActivity;
  readonly attention?: MorningAttention;
  readonly reviewNotes?: readonly ReviewNote[];
}

interface CrewRunFile {
  readonly runId: string;
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  readonly resumeCount: number;
  readonly status: string;
  readonly budgetCapUsd?: number;
}

interface PreparedJobFile {
  readonly evidence?: FrozenEvidenceBundle;
  readonly analysis?: AnalysisResult;
  readonly diagnosisOnly?: boolean;
}

interface StateDirSnapshot {
  readonly stateDir: string;
  readonly stateLabel: string;
  readonly receipts: readonly CommitBoundReceipt[];
  readonly prCandidates: readonly PrCandidateRecord[];
  readonly spendReservations: readonly SpendReservation[];
  readonly repairAttempts: readonly { readonly runId: string; readonly attempt: RepairAttemptRecord }[];
  readonly evidenceBundles: readonly FrozenEvidenceBundle[];
  readonly replays: readonly DifferentialReplayResult[];
  readonly humanDecisions: readonly HumanDecisionAuditRecord[];
  readonly flakyDiagnoses: readonly FlakyDiagnosisRecord[];
  readonly omegaRuns: readonly DurableRunRecord[];
  readonly reportsByRunId: ReadonlyMap<string, NineAmReportData>;
  readonly preparedByRunId: ReadonlyMap<string, PreparedJobFile>;
  readonly tirionResultsByKey: ReadonlyMap<string, TirionRawResultMeta>;
  readonly latestShiftRun: ShiftRunRecord | null;
  readonly latestHeartbeat: ShiftHeartbeatRecord | null;
  readonly taskStates: readonly TaskStateRecord[];
  readonly crewRun: CrewRunFile | null;
  readonly crewLogEvents: readonly RunLogEvent[];
  readonly recoveryProof: RecoveryProofVerification | null;
}

const CREW_JOB_SUFFIX_RE = /^(job-[0-9a-f]{16})(?:-a\d+|-verify|_lane_a_author(?:_\d+)?)$/;

export function normalizeLogicalRunId(runId: string): string {
  return CREW_JOB_SUFFIX_RE.exec(runId)?.[1] ?? runId;
}

function loadPreparedByRunId(stateDir: string): Map<string, PreparedJobFile> {
  const map = new Map<string, PreparedJobFile>();
  const preparedDir = path.join(stateDir, 'crew-tools', 'prepared');
  if (!fs.existsSync(preparedDir)) return map;
  for (const name of fs.readdirSync(preparedDir)) {
    if (!name.endsWith('.json')) continue;
    const runId = name.slice(0, -'.json'.length);
    const parsed = readJsonIfExists<PreparedJobFile>(path.join(preparedDir, name));
    if (parsed) map.set(runId, parsed);
  }
  return map;
}

/**
 * Matches a later commit-bound SonarGateStore record by exact PR number and exact candidate head SHA.
 * Never mutates the original immutable receipt or borrows a gate from a different PR or commit SHA.
 */
export function resolveEffectiveSonarGate(params: {
  readonly stateDir: string;
  readonly receipt: CommitBoundReceipt;
  readonly prCandidate: PrCandidateRecord | null;
}): { readonly gate: SonarGateResult; readonly upgradedFromStore: boolean } {
  const { stateDir, receipt, prCandidate } = params;
  const fallback = { gate: receipt.sonarGate, upgradedFromStore: false };
  if (!prCandidate?.prNumber || prCandidate.prNumber <= 0) return fallback;
  if (prCandidate.headCommit !== receipt.headCommit) return fallback;
  const store = new SonarGateStore(stateDir);
  let latest;
  try {
    latest = store.latest(prCandidate.prNumber, receipt.headCommit);
  } catch {
    return fallback;
  }
  if (!latest) return fallback;
  const res = latest.result;
  if (latest.pr !== prCandidate.prNumber || latest.commit !== receipt.headCommit) return fallback;
  if (res.expectedHeadCommit !== receipt.headCommit) return fallback;
  if (res.status === 'passed') {
    if (
      !res.commitBound ||
      res.analyzedCommitSha !== receipt.headCommit ||
      res.pullRequestKey !== String(prCandidate.prNumber)
    ) {
      return fallback;
    }
  }
  const receiptPrePr =
    receipt.sonarGate.status === 'unavailable' || receipt.sonarGate.status === 'not_checked';
  const laterOrSame =
    !receipt.sonarGate.checkedAt ||
    (Boolean(res.checkedAt) && res.checkedAt >= receipt.sonarGate.checkedAt);
  if (!receiptPrePr && !laterOrSame) return fallback;
  return { gate: res, upgradedFromStore: true };
}

interface TirionRawResultMeta {
  readonly exitCode: number | null;
  readonly exitClassification: string | null;
  readonly outcomeStatus: string | null;
  readonly outcomeReason: string | null;
  readonly incompleteReason: string | null;
  readonly modelSteps: number | null;
  readonly error: string | null;
}

function safeStateLabel(dirPath: string): string {
  const base = path.basename(path.resolve(dirPath));
  const cleaned = base.replace(/^\.+/, '').replaceAll(/[^A-Za-z0-9_-]+/g, '-');
  return cleaned || 'state';
}

function readJsonIfExists<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function loadTirionResultMetas(stateDir: string): Map<string, TirionRawResultMeta> {
  const map = new Map<string, TirionRawResultMeta>();
  const tirionDir = path.join(stateDir, 'tirion-results');
  if (!fs.existsSync(tirionDir)) return map;

  for (const name of fs.readdirSync(tirionDir)) {
    if (!name.endsWith('.json')) continue;
    const match = /^(.+)-attempt-(\d+)\.json$/.exec(name);
    if (!match) continue;
    const raw = readJsonIfExists<Record<string, unknown>>(path.join(tirionDir, name));
    if (!raw) continue;

    const outcome = raw.outcome as Record<string, unknown> | undefined;
    const incomplete = raw.incomplete as Record<string, unknown> | undefined;
    const meta: TirionRawResultMeta = {
      exitCode: typeof raw.exit_code === 'number' ? raw.exit_code : null,
      exitClassification: typeof raw.exit_classification === 'string' ? raw.exit_classification : null,
      outcomeStatus: typeof outcome?.status === 'string' ? outcome.status : null,
      outcomeReason: typeof outcome?.reason === 'string' ? outcome.reason : null,
      incompleteReason: typeof incomplete?.reason === 'string' ? incomplete.reason : null,
      modelSteps: typeof raw.model_steps === 'number' ? raw.model_steps : null,
      error: typeof raw.error === 'string' ? redactSecrets(raw.error) : null,
    };
    map.set(`${match[1]}#${match[2]}`, meta);
  }
  return map;
}

function loadReportsByRunId(stateDir: string): Map<string, NineAmReportData> {
  const reports = new Map<string, NineAmReportData>();
  const reportsRoot = path.join(stateDir, 'reports');
  if (!fs.existsSync(reportsRoot)) return reports;

  for (const entry of fs.readdirSync(reportsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const reportJson = readJsonIfExists<NineAmReportData>(
      path.join(reportsRoot, entry.name, 'report.json'),
    );
    if (reportJson && reportJson.runId) {
      reports.set(reportJson.runId, reportJson);
    }
  }
  return reports;
}

async function loadStateDirSnapshot(stateDir: string, recordedOnly: boolean): Promise<StateDirSnapshot> {
  const resolved = path.resolve(stateDir);
  const label = safeStateLabel(resolved);
  const ledgerPath = path.join(resolved, 'nightwatch-ledger.sqlite');
  const omegaPath = path.join(resolved, 'omega-durable-runs.sqlite');

  let receipts: CommitBoundReceipt[] = [];
  let prCandidates: PrCandidateRecord[] = [];
  let spendReservations: SpendReservation[] = [];
  let repairAttempts: Array<{ runId: string; attempt: RepairAttemptRecord }> = [];
  let evidenceBundles: FrozenEvidenceBundle[] = [];
  let replays: DifferentialReplayResult[] = [];
  let humanDecisions: HumanDecisionAuditRecord[] = [];
  let flakyDiagnoses: FlakyDiagnosisRecord[] = [];
  let latestShiftRun: ShiftRunRecord | null = null;
  let latestHeartbeat: ShiftHeartbeatRecord | null = null;
  let taskStates: TaskStateRecord[] = [];

  if (fs.existsSync(ledgerPath)) {
    const ledger = new NightwatchLedgerStore(ledgerPath, { readOnly: recordedOnly });
    try {
      receipts = ledger.listReceipts();
      prCandidates = ledger.listPrCandidates();
      spendReservations = ledger.listAllSpendReservations();
      repairAttempts = ledger.listAllRepairAttempts();
      evidenceBundles = ledger.listAllEvidenceBundles();
      replays = ledger.listAllReplays();
      humanDecisions = ledger.listHumanDecisions();
      flakyDiagnoses = ledger.listFlakyDiagnoses();
      latestShiftRun = ledger.getLatestShiftRun() ?? null;
      latestHeartbeat = ledger.getLatestShiftHeartbeat(latestShiftRun?.shiftId) ?? null;
      taskStates = ledger.listTaskStates();
    } finally {
      ledger.close();
    }
  }

  let omegaRuns: DurableRunRecord[] = [];
  if (!recordedOnly && fs.existsSync(omegaPath)) {
    const omega = await OmegaCheckpointEngine.open(resolved);
    try {
      omegaRuns = await omega.listRuns();
    } finally {
      omega.close();
    }
  }

  const crewRun = readJsonIfExists<CrewRunFile>(path.join(resolved, 'crew-run.json'));
  const crewLogEvents = crewRun
    ? readRunLogEvents(path.join(resolved, 'runs', `${crewRun.runId}.jsonl`)).events
    : [];
  const recoveryProof = readJsonIfExists<RecoveryProofVerification>(
    path.join(resolved, 'recovery-proof-report.json'),
  );

  return {
    stateDir: resolved,
    stateLabel: label,
    receipts,
    prCandidates,
    spendReservations,
    repairAttempts,
    evidenceBundles,
    replays,
    humanDecisions,
    flakyDiagnoses,
    omegaRuns,
    reportsByRunId: loadReportsByRunId(resolved),
    preparedByRunId: loadPreparedByRunId(resolved),
    tirionResultsByKey: loadTirionResultMetas(resolved),
    latestShiftRun,
    latestHeartbeat,
    taskStates,
    crewRun,
    crewLogEvents,
    recoveryProof,
  };
}

export function parseDiffStatSummary(diffStat: string | null | undefined): {
  readonly available: boolean;
  readonly filesChanged: number | null;
  readonly insertions: number | null;
  readonly deletions: number | null;
  readonly totalChangedLines: number | null;
  readonly diffStat: string | null;
} {
  if (!diffStat || !diffStat.trim()) {
    return {
      available: false,
      filesChanged: null,
      insertions: null,
      deletions: null,
      totalChangedLines: null,
      diffStat: null,
    };
  }
  // Bounded repeats keep these linear on long input.
  const filesMatch = /(\d{1,9})\s{1,4}files?\s{1,4}changed/.exec(diffStat);
  const insMatch = /(\d{1,9})\s{1,4}insertions?\(\+\)/.exec(diffStat);
  const delMatch = /(\d{1,9})\s{1,4}deletions?\(-\)/.exec(diffStat);
  const filesChanged = filesMatch ? Number.parseInt(filesMatch[1], 10) : null;
  const insertions = insMatch ? Number.parseInt(insMatch[1], 10) : 0;
  const deletions = delMatch ? Number.parseInt(delMatch[1], 10) : 0;
  const totalChangedLines = filesChanged === null ? null : insertions + deletions;

  return {
    available: true,
    filesChanged,
    insertions: filesChanged === null ? null : insertions,
    deletions: filesChanged === null ? null : deletions,
    totalChangedLines,
    diffStat: redactSecrets(diffStat.trim()),
  };
}

function parsePublicTestsSummary(summary: string | null | undefined): {
  readonly passedCount: number | null;
  readonly failedCount: number | null;
  readonly excerpt: string | null;
} {
  if (!summary || !summary.trim()) {
    return { passedCount: null, failedCount: null, excerpt: null };
  }
  const clean = redactSecrets(summary);
  const testsLineMatch = /Tests\s+([^\r\n]+)/.exec(clean);
  let passedCount: number | null = null;
  let failedCount: number | null = null;

  if (testsLineMatch) {
    const line = testsLineMatch[1];
    const passMatch = /(\d{1,9})\s{1,4}passed/.exec(line);
    const failMatch = /(\d{1,9})\s{1,4}failed/.exec(line);
    if (passMatch) passedCount = Number.parseInt(passMatch[1], 10);
    if (failMatch) failedCount = Number.parseInt(failMatch[1], 10);
  }

  const lines = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const excerpt = lines.slice(-4).join(' | ');
  return {
    passedCount,
    failedCount,
    excerpt: excerpt || null,
  };
}

function loadScoutSummary(
  snapshots: readonly StateDirSnapshot[],
  scoutRankingPath?: string,
): ShiftScoutSummary {
  if (scoutRankingPath) {
    const ranking = readJsonIfExists<SonarFullRankingReport>(path.resolve(scoutRankingPath));
    if (ranking && typeof ranking.totalOpenIssues === 'number') {
      return {
        available: true,
        sourceLabel: path.basename(scoutRankingPath),
        projectKey: ranking.projectKey ?? null,
        branch: ranking.branch ?? null,
        analyzedBranchSha: ranking.analyzedBranchSha ?? null,
        fetchedAt: ranking.fetchedAt ?? null,
        totalOpenIssues: ranking.totalOpenIssues,
        replayableIssues: ranking.replayableIssuesCount ?? null,
        skippedIssues: ranking.skippedIssuesCount ?? null,
        skipReasonBreakdown: ranking.skipReasonBreakdown ?? null,
      };
    }
  }

  for (const snap of snapshots) {
    const localScout = readJsonIfExists<SonarFullRankingReport>(
      path.join(snap.stateDir, 'scout-ranking.json'),
    );
    if (localScout && typeof localScout.totalOpenIssues === 'number') {
      return {
        available: true,
        sourceLabel: `${snap.stateLabel}/scout-ranking.json`,
        projectKey: localScout.projectKey ?? null,
        branch: localScout.branch ?? null,
        analyzedBranchSha: localScout.analyzedBranchSha ?? null,
        fetchedAt: localScout.fetchedAt ?? null,
        totalOpenIssues: localScout.totalOpenIssues,
        replayableIssues: localScout.replayableIssuesCount ?? null,
        skippedIssues: localScout.skippedIssuesCount ?? null,
        skipReasonBreakdown: localScout.skipReasonBreakdown ?? null,
      };
    }
  }

  for (const snap of snapshots) {
    for (const report of snap.reportsByRunId.values()) {
      const scout: SonarScoutReport | undefined = report.analysis?.sonarScout;
      if (scout) {
        const skippedFromRejected =
          scout.rejected.securityOrHotspot +
          scout.rejected.sensitiveFile +
          scout.rejected.nonSourceOrScript +
          scout.rejected.unsupportedRule +
          scout.rejected.missingPublicTest;
        return {
          available: true,
          sourceLabel: `${snap.stateLabel}/${report.runId}`,
          projectKey: scout.projectKey,
          branch: scout.branch,
          analyzedBranchSha: scout.analyzedBranchSha,
          fetchedAt: scout.fetchedAt,
          totalOpenIssues: scout.totalOpenIssues,
          replayableIssues: scout.replayableIssuesCount ?? scout.eligibleCandidates.length,
          skippedIssues: scout.skippedIssuesCount ?? skippedFromRejected,
          skipReasonBreakdown: scout.skipReasonBreakdown ?? {
            security_or_hotspot: scout.rejected.securityOrHotspot,
            sensitive_file: scout.rejected.sensitiveFile,
            non_source_or_script: scout.rejected.nonSourceOrScript,
            unsupported_rule: scout.rejected.unsupportedRule,
            missing_public_test: scout.rejected.missingPublicTest,
          },
        };
      }
    }
  }

  for (const snap of snapshots) {
    const tickEvents = snap.crewLogEvents.filter(
      (e) => e.role === 'scout' && e.event === 'step_end' && /^Scout tick /.test(e.detail),
    );
    if (tickEvents.length === 0) continue;
    let candidatesFound: number | null = null;
    let totalAdmitted = 0;
    for (const ev of tickEvents) {
      const m = /found (\d+) Sonar candidate\(s\); admitted (\d+)/.exec(ev.detail);
      if (m) {
        const found = Number.parseInt(m[1]!, 10);
        if (candidatesFound === null) candidatesFound = found;
        totalAdmitted += Number.parseInt(m[2]!, 10);
      }
    }
    const skippedOpenPrJobs = new Set<string>();
    for (const ev of snap.crewLogEvents) {
      if (ev.role === 'scout' && ev.event === 'skipped' && /^open PR #\d+ already covers /.test(ev.detail)) {
        skippedOpenPrJobs.add(ev.jobId);
      }
    }
    let projectKey: string | null = null;
    let analyzedBranchSha: string | null = null;
    let fetchedAt: string | null = null;
    for (const prep of snap.preparedByRunId.values()) {
      const sf = prep.analysis?.selectedFinding;
      if (!projectKey && sf?.sonarProjectKey) projectKey = sf.sonarProjectKey;
      if (!analyzedBranchSha && prep.analysis?.baseCommit) analyzedBranchSha = prep.analysis.baseCommit;
      if (!fetchedAt && prep.analysis?.analyzedAt) fetchedAt = prep.analysis.analyzedAt;
      if (projectKey && analyzedBranchSha && fetchedAt) break;
    }
    if (!fetchedAt && tickEvents[0]?.at) {
      const ms = Date.parse(tickEvents[0].at);
      fetchedAt = Number.isFinite(ms) ? new Date(ms).toISOString() : tickEvents[0].at;
    }
    const skippedCount = skippedOpenPrJobs.size;
    return {
      available: true,
      sourceLabel: `${snap.stateLabel}/crew-scout`,
      projectKey,
      branch: null,
      analyzedBranchSha,
      fetchedAt,
      totalOpenIssues: null,
      replayableIssues: candidatesFound,
      skippedIssues: skippedCount > 0 ? skippedCount : null,
      admittedJobs: totalAdmitted,
      scoutScansCompleted: tickEvents.length,
      skipReasonBreakdown: skippedCount > 0 ? { already_covered_by_open_pr: skippedCount } : null,
    };
  }

  return {
    available: false,
    sourceLabel: null,
    projectKey: null,
    branch: null,
    analyzedBranchSha: null,
    fetchedAt: null,
    totalOpenIssues: null,
    replayableIssues: null,
    skippedIssues: null,
    skipReasonBreakdown: null,
  };
}

function collectRepairWindow(
  snapshots: readonly StateDirSnapshot[],
): { startedAt: string | null; endedAt: string | null; durationMs: number | null } {
  const timestamps: number[] = [];
  const pushIso = (val: string | null | undefined) => {
    if (!val) return;
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) timestamps.push(ms);
  };

  for (const snap of snapshots) {
    for (const s of snap.spendReservations) {
      pushIso(s.createdAt);
      pushIso(s.updatedAt);
    }
    for (const { attempt } of snap.repairAttempts) {
      pushIso(attempt.startedAt);
      pushIso(attempt.endedAt);
    }
    for (const r of snap.receipts) pushIso(r.issuedAt);
    for (const rpl of snap.replays) pushIso(rpl.executedAt);
    for (const dec of snap.humanDecisions) pushIso(dec.createdAt);
  }

  if (timestamps.length === 0) {
    return { startedAt: null, endedAt: null, durationMs: null };
  }
  const minMs = Math.min(...timestamps);
  const maxMs = Math.max(...timestamps);
  return {
    startedAt: new Date(minMs).toISOString(),
    endedAt: new Date(maxMs).toISOString(),
    durationMs: Math.max(0, maxMs - minMs),
  };
}

function resolveCrewRunEndedAtMs(snap: StateDirSnapshot, explicitEndedAtMs?: number): number | null {
  if (!snap.crewRun) return null;
  if (typeof explicitEndedAtMs === 'number' && Number.isFinite(explicitEndedAtMs)) {
    return explicitEndedAtMs;
  }
  const existingMorning = readJsonIfExists<{ crewActivity?: { runId?: string; endedAtMs?: number } }>(
    path.join(snap.stateDir, 'reports', 'morning-report.json'),
  );
  if (
    existingMorning?.crewActivity?.runId === snap.crewRun.runId &&
    typeof existingMorning.crewActivity.endedAtMs === 'number' &&
    Number.isFinite(existingMorning.crewActivity.endedAtMs)
  ) {
    return existingMorning.crewActivity.endedAtMs;
  }
  const logTimestamps = snap.crewLogEvents
    .map((e) => Date.parse(e.at))
    .filter((ms) => Number.isFinite(ms));
  const stopEvents = snap.crewLogEvents
    .filter((e) => e.role === 'controller' && e.event === 'stopping')
    .map((e) => Date.parse(e.at))
    .filter((ms) => Number.isFinite(ms));
  if (logTimestamps.length > 0) {
    return Math.max(...logTimestamps, ...(stopEvents.length > 0 ? stopEvents : []));
  }
  if (snap.crewRun.status === 'finished') {
    return snap.crewRun.deadlineMs;
  }
  return null;
}

function collectShiftWindow(
  snapshots: readonly StateDirSnapshot[],
  crewEndedAtMs?: number,
): { startedAt: string | null; endedAt: string | null; durationMs: number | null } {
  const crewSnaps = snapshots.filter((s) => s.crewRun !== null);
  if (crewSnaps.length > 0 && crewSnaps.length === snapshots.length) {
    const starts: number[] = [];
    const ends: number[] = [];
    for (const snap of crewSnaps) {
      const cr = snap.crewRun!;
      if (Number.isFinite(cr.startedAtMs)) starts.push(cr.startedAtMs);
      const endMs = resolveCrewRunEndedAtMs(snap, crewEndedAtMs);
      if (endMs !== null && Number.isFinite(endMs)) ends.push(endMs);
    }
    if (starts.length > 0 && ends.length > 0) {
      const minMs = Math.min(...starts);
      const maxMs = Math.max(...ends);
      return {
        startedAt: new Date(minMs).toISOString(),
        endedAt: new Date(maxMs).toISOString(),
        durationMs: Math.max(0, maxMs - minMs),
      };
    }
  }

  const timestamps: number[] = [];
  const pushIso = (val: string | null | undefined) => {
    if (!val) return;
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) timestamps.push(ms);
  };

  for (const snap of snapshots) {
    if (snap.crewRun) {
      if (Number.isFinite(snap.crewRun.startedAtMs)) timestamps.push(snap.crewRun.startedAtMs);
      const endMs = resolveCrewRunEndedAtMs(snap, crewEndedAtMs);
      if (endMs !== null && Number.isFinite(endMs)) timestamps.push(endMs);
    }
    if (snap.latestShiftRun) {
      pushIso(snap.latestShiftRun.startedAt);
      pushIso(snap.latestShiftRun.endedAt);
    }
    if (snap.latestHeartbeat) {
      pushIso(snap.latestHeartbeat.heartbeatAt);
    }
    for (const run of snap.omegaRuns) {
      pushIso(run.createdAt);
      pushIso(run.startedAt);
      pushIso(run.endedAt);
    }
    for (const s of snap.spendReservations) {
      pushIso(s.createdAt);
      pushIso(s.updatedAt);
    }
    for (const { attempt } of snap.repairAttempts) {
      pushIso(attempt.startedAt);
      pushIso(attempt.endedAt);
    }
    for (const r of snap.receipts) pushIso(r.issuedAt);
    for (const rpl of snap.replays) pushIso(rpl.executedAt);
    for (const dec of snap.humanDecisions) pushIso(dec.createdAt);
  }

  if (timestamps.length === 0) {
    return { startedAt: null, endedAt: null, durationMs: null };
  }
  const minMs = Math.min(...timestamps);
  const maxMs = Math.max(...timestamps);
  return {
    startedAt: new Date(minMs).toISOString(),
    endedAt: new Date(maxMs).toISOString(),
    durationMs: Math.max(0, maxMs - minMs),
  };
}

/** Work that was in flight before the kill and had an outcome afterwards. */
function interruptedWorkFinished(kill: NonNullable<RecoveryProofVerification['cycles']>[number]): string[] {
  const inFlight = new Set(
    kill.preKill.omegaRuns.filter((r) => r.status === 'running' || r.status === 'queued').map((r) => r.nightwatchRunId),
  );
  return kill.postRecovery.omegaRuns
    .filter((r) => inFlight.has(r.nightwatchRunId) && r.status !== 'running' && r.status !== 'queued')
    .map((r) => r.nightwatchRunId);
}

function collectRecoveries(snapshots: readonly StateDirSnapshot[]): ShiftSummary['recoveries'] {
  const events: RecoveryEventSummary[] = [];
  let crashRecoveryCount = 0;
  let requeueCount = 0;
  let controllerRestartCount = 0;
  let explainedRestartCount = 0;
  let proofMode: 'automated_taskkill' | 'manual_reboot' | null = null;
  let proofPassed: boolean | null = null;

  for (const snap of snapshots) {
    for (const run of snap.omegaRuns) {
      const nwRunId = String(run.metadata?.nightwatchRunId ?? run.id);
      for (const cp of run.checkpoints ?? []) {
        if (cp.reason.startsWith('recovered_stale:')) {
          crashRecoveryCount += 1;
          events.push({
            runId: nwRunId,
            stateLabel: snap.stateLabel,
            kind: 'crash_recovery',
            reason: cp.reason,
            timestamp: cp.createdAt,
          });
        } else if (cp.reason.startsWith('requeued:')) {
          requeueCount += 1;
          events.push({
            runId: nwRunId,
            stateLabel: snap.stateLabel,
            kind: 'requeue',
            reason: cp.reason,
            timestamp: cp.createdAt,
          });
        }
      }
    }

    // A proof left behind by an earlier shift says nothing about this one.
    const proofShiftId = snap.recoveryProof?.postRecovery.shiftRun?.shiftId ?? snap.recoveryProof?.preKill.shiftRun?.shiftId;
    const proof =
      snap.recoveryProof && (!snap.crewRun || proofShiftId === undefined || proofShiftId === snap.crewRun.runId)
        ? snap.recoveryProof
        : null;
    if (proof) {
      proofMode = proof.mode;
      proofPassed = proof.passed;
    }
    const kills = proof?.cycles ?? [];
    const restarts = snap.crewRun ? restartEvidence(snap.crewLogEvents) : [];
    const count = Math.max(kills.length, restarts.length, snap.crewRun?.resumeCount ?? 0);
    for (let i = 0; i < count; i++) {
      const kill = kills[i];
      const restart = restarts[i];
      const killLabel = kill ? ` (${kill.killMethod} PID ${kill.killedPid ?? 'n/a'})` : '';
      const finished = kill ? interruptedWorkFinished(kill) : [];
      const findings = [
        ...(restart ? [describeInterrupted(restart.interrupted)] : []),
        ...(finished.length > 0 ? [`work in flight finished after the restart (${finished.join(', ')})`] : []),
        ...(!restart && finished.length === 0 ? ['no run-log record of what it interrupted'] : []),
      ];
      controllerRestartCount += 1;
      if ((restart?.interrupted.length ?? 0) > 0 || finished.length > 0) explainedRestartCount += 1;
      events.push({
        runId: snap.crewRun?.runId ?? proofShiftId ?? 'shift',
        stateLabel: snap.stateLabel,
        kind: 'controller_restart',
        reason: `Controller restart #${i + 1}${killLabel}: ${findings.join('; ')}.`,
        timestamp:
          restart?.restartedAt ??
          kill?.postKill.capturedAt ??
          new Date(snap.crewRun?.startedAtMs ?? 0).toISOString(),
      });
    }
  }

  events.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return {
    totalCount: events.length,
    crashRecoveryCount,
    requeueCount,
    ...(controllerRestartCount > 0
      ? {
          controllerRestartCount,
          explainedRestartCount,
          proofMode,
          proofPassed,
        }
      : {}),
    events,
  };
}

function collectSpendSummary(
  snapshots: readonly StateDirSnapshot[],
  shiftBudgetCapUsd?: number,
): ShiftSummary['spend'] {
  let totalSettledUsd = 0;
  let totalReservedUsd = 0;
  let activeUnsettledUsd = 0;
  let reservationCount = 0;
  let unsettledReservationCount = 0;
  let attemptCount = 0;
  let runCapsSum = 0;
  let hasAnyRunCap = false;

  for (const snap of snapshots) {
    const runCapByRunId = new Map<string, number>();
    for (const run of snap.omegaRuns) {
      const nwRunId = String(run.metadata?.nightwatchRunId ?? run.id);
      const cap = run.metadata?.maxBudgetUsd;
      if (typeof cap === 'number' && Number.isFinite(cap)) {
        runCapByRunId.set(nwRunId, cap);
      }
    }
    for (const receipt of snap.receipts) {
      const cap = receipt.spendSummary?.maxBudgetUsd;
      if (typeof cap === 'number' && Number.isFinite(cap) && !runCapByRunId.has(receipt.runId)) {
        runCapByRunId.set(receipt.runId, cap);
      }
    }
    for (const cap of runCapByRunId.values()) {
      runCapsSum += cap;
      hasAnyRunCap = true;
    }

    for (const res of snap.spendReservations) {
      reservationCount += 1;
      totalReservedUsd += res.reservedUsd;
      totalSettledUsd += res.settledUsd ?? 0;
      if (res.status === 'reserved') {
        activeUnsettledUsd += res.reservedUsd;
        unsettledReservationCount += 1;
      }
    }
    attemptCount += snap.repairAttempts.length;
  }

  let totalCapUsd: number | null = null;
  let capSource: 'override' | 'run_caps_sum' | 'missing' = 'missing';
  const shiftRunWithCap = snapshots.find((s) => s.latestShiftRun !== null)?.latestShiftRun ?? null;
  if (typeof shiftBudgetCapUsd === 'number' && Number.isFinite(shiftBudgetCapUsd)) {
    totalCapUsd = Number(shiftBudgetCapUsd.toFixed(6));
    capSource = 'override';
  } else if (shiftRunWithCap && Number.isFinite(shiftRunWithCap.budgetCapUsd)) {
    totalCapUsd = Number(shiftRunWithCap.budgetCapUsd.toFixed(6));
    capSource = 'override';
  } else if (hasAnyRunCap) {
    totalCapUsd = Number(runCapsSum.toFixed(6));
    capSource = 'run_caps_sum';
  }

  return {
    totalSettledUsd: Number(totalSettledUsd.toFixed(6)),
    totalReservedUsd: Number(totalReservedUsd.toFixed(6)),
    activeUnsettledUsd: Number(activeUnsettledUsd.toFixed(6)),
    totalCapUsd,
    capSource,
    reservationCount,
    unsettledReservationCount,
    attemptCount,
  };
}

function collectSchedulerSummary(
  snapshots: readonly StateDirSnapshot[],
): ShiftSchedulerSummary | undefined {
  const shiftSnap = snapshots.find(
    (s) => s.latestShiftRun !== null || s.latestHeartbeat !== null || s.taskStates.length > 0,
  );
  if (!shiftSnap) return undefined;

  const shift = shiftSnap.latestShiftRun;
  const hb = shiftSnap.latestHeartbeat;
  const allTaskStates = snapshots.flatMap((s) => s.taskStates);
  const quarantined = allTaskStates.filter((t) => t.status === 'quarantined');
  const reused = allTaskStates.filter((t) => t.status === 'reused_existing_pr');

  return {
    available: true,
    shiftId: shift?.shiftId ?? hb?.shiftId ?? null,
    status: shift?.status ?? hb?.status ?? null,
    stopReason: shift?.stopReason ? redactSecrets(shift.stopReason) : null,
    startedAt: shift?.startedAt ?? null,
    deadlineAt: shift?.deadlineAt ?? null,
    endedAt: shift?.endedAt ?? null,
    resumeCount: shift?.resumeCount ?? 0,
    heartbeat: {
      lastHeartbeatAt: hb?.heartbeatAt ?? null,
      phase: hb?.phase ?? null,
      pid: hb?.pid ?? null,
      activeRunId: hb?.activeRunId ?? null,
      activeFindingId: hb?.activeFindingId ?? null,
      detail: hb?.detail ? redactSecrets(hb.detail) : null,
    },
    pacing: {
      budgetCapUsd: shift?.budgetCapUsd ?? null,
      perSessionCapUsd: shift?.perSessionCapUsd ?? null,
      committedUsd: hb?.committedUsd ?? null,
      remainingUsd: hb?.remainingUsd ?? null,
      pacedAllowanceUsd: hb?.pacedAllowanceUsd ?? null,
      pacingWaitsCount: shift?.pacingWaitsCount ?? 0,
      totalPacingWaitMs: shift?.totalPacingWaitMs ?? 0,
      providerCapCount: shift?.providerCapCount ?? 0,
      lastProviderCapReason: shift?.lastProviderCapReason
        ? redactSecrets(shift.lastProviderCapReason)
        : null,
    },
    quarantine: {
      count: quarantined.length,
      items: quarantined.map((t) => ({
        findingId: t.findingId,
        ruleId: t.ruleId,
        file: t.file,
        symbol: t.symbol,
        failureCount: t.failureCount,
        reason: t.quarantineReason ? redactSecrets(t.quarantineReason) : null,
        quarantinedAt: t.quarantinedAt,
      })),
    },
    reusedExistingPrs: {
      count: reused.length,
      items: reused.map((t) => ({
        findingId: t.findingId,
        prNumber: t.prNumber,
        prUrl: t.prUrl,
        branchName: t.branchName,
      })),
    },
  };
}

function classifyFailure(
  attempt: RepairAttemptRecord,
  tirionMeta: TirionRawResultMeta | undefined,
): { category: RejectedAttemptCategory; categoryLabel: string; rootCause: string } {
  const errText = redactSecrets(attempt.errorSummary ?? tirionMeta?.error ?? '').trim();
  const lower = errText.toLowerCase();

  if (tirionMeta?.incompleteReason === 'fail_on_ask' || lower.includes('permission')) {
    return {
      category: 'permission_blocked',
      categoryLabel: 'Permission Ask Blocked',
      rootCause:
        errText ||
        'Tirion non-interactive session blocked by --prompt-permission-mode fail-on-ask.',
    };
  }
  if (lower.includes('diff policy') || lower.includes('150') || lower.includes('exceeds diff')) {
    return {
      category: 'diff_policy_rejected',
      categoryLabel: 'Diff Policy Rejected (>150 lines)',
      rootCause: errText || 'Candidate patch exceeded maximum diff policy size.',
    };
  }
  if (
    tirionMeta?.outcomeReason === 'step_limit' ||
    tirionMeta?.incompleteReason === 'step_limit' ||
    lower.includes('step_limit') ||
    lower.includes('step limit')
  ) {
    const stepsNote = tirionMeta?.modelSteps ? ` (${tirionMeta.modelSteps} model steps)` : '';
    return {
      category: 'step_limit',
      categoryLabel: 'Tirion Step Limit',
      rootCause:
        errText ||
        `Tirion reached its step limit${stepsNote} before completing cleanly (exit_code=${tirionMeta?.exitCode ?? attempt.exitCode ?? 'unknown'}).`,
    };
  }
  return {
    category: 'other_failure',
    categoryLabel: 'Repair Attempt Failed',
    rootCause: errText || `Repair attempt ended with status "${attempt.status}".`,
  };
}

function buildFindingByRunMap(snap: StateDirSnapshot): Map<string, string> {
  const findingByRun = new Map<string, string>();
  const setFor = (runId: string, findingId: string) => {
    findingByRun.set(runId, findingId);
    const base = normalizeLogicalRunId(runId);
    if (base !== runId && !findingByRun.has(base)) {
      findingByRun.set(base, findingId);
    }
  };
  for (const ev of snap.evidenceBundles) {
    setFor(ev.runId, ev.findingId);
  }
  for (const rcpt of snap.receipts) {
    setFor(rcpt.runId, rcpt.findingId);
  }
  for (const [runId, prep] of snap.preparedByRunId) {
    const fid = prep.analysis?.selectedFinding?.findingId ?? prep.evidence?.findingId;
    if (fid && !findingByRun.has(runId)) setFor(runId, fid);
  }
  return findingByRun;
}

function lookupFindingId(findingByRun: ReadonlyMap<string, string>, runId: string): string | null {
  return findingByRun.get(runId) ?? findingByRun.get(normalizeLogicalRunId(runId)) ?? null;
}

function collectRepairAttemptFailures(
  snap: StateDirSnapshot,
  findingByRun: ReadonlyMap<string, string>,
): RejectedAttemptEntry[] {
  const out: RejectedAttemptEntry[] = [];
  for (const { runId, attempt } of snap.repairAttempts) {
    const tirionMeta = snap.tirionResultsByKey.get(`${runId}#${attempt.attemptIndex}`);
    const hitStepLimit =
      tirionMeta?.outcomeReason === 'step_limit' ||
      tirionMeta?.incompleteReason === 'step_limit';
    if (attempt.status === 'succeeded' && !hitStepLimit) continue;

    const classified = classifyFailure(attempt, tirionMeta);
    const statusLabel =
      attempt.status === 'succeeded' && hitStepLimit ? 'incomplete (step_limit)' : attempt.status;
    out.push({
      id: `${snap.stateLabel}:${runId}:attempt-${attempt.attemptIndex}`,
      runId,
      stateLabel: snap.stateLabel,
      findingId: lookupFindingId(findingByRun, runId),
      attemptIndex: attempt.attemptIndex,
      category: classified.category,
      categoryLabel: classified.categoryLabel,
      status: statusLabel,
      rootCause: classified.rootCause,
      costUsd: attempt.usage?.estimatedUsd ?? null,
      timestamp: attempt.endedAt || attempt.startedAt,
      tirionSessionId: attempt.tirionSessionId,
      modelSteps: tirionMeta?.modelSteps ?? attempt.usage?.modelSteps ?? null,
      worktreeHead: attempt.worktreeHead,
    });
  }
  return out;
}

function collectUnsettledReservationFailures(
  snap: StateDirSnapshot,
  findingByRun: ReadonlyMap<string, string>,
): RejectedAttemptEntry[] {
  const attemptsByRun = new Set(
    snap.repairAttempts.map((a) => `${a.runId}#${a.attempt.attemptIndex}`),
  );
  const out: RejectedAttemptEntry[] = [];
  for (const res of snap.spendReservations) {
    if (res.status !== 'reserved' || attemptsByRun.has(`${res.runId}#${res.attemptIndex}`)) continue;
    out.push({
      id: `${snap.stateLabel}:${res.runId}:unsettled-${res.attemptIndex}`,
      runId: res.runId,
      stateLabel: snap.stateLabel,
      findingId: lookupFindingId(findingByRun, res.runId),
      attemptIndex: res.attemptIndex,
      category: 'interrupted_crash',
      categoryLabel: 'Interrupted / Crash Before Completion',
      status: 'interrupted',
      rootCause: `Spend reservation ${res.reservationId} ($${res.reservedUsd.toFixed(2)}) was never settled because the run was interrupted or crashed mid-attempt.`,
      costUsd: res.settledUsd,
      timestamp: res.updatedAt || res.createdAt,
      tirionSessionId: null,
      modelSteps: null,
      worktreeHead: null,
    });
  }
  return out;
}

/** The module the public tests could not import on the base commit, when that is why they failed there. */
function missingTestImport(replay: DifferentialReplayResult): string | null {
  if (replay.differentialVerdict !== 'not_reproduced_on_base' || publicOutcome(replay.base) !== 'fail') return null;
  return /(?:Failed to resolve import|Cannot find (?:module|package)) \\?["']([^"'\\]+)/.exec(replay.base.publicTestsSummary)?.[1] ?? null;
}

function collectFailedReplayEntries(
  snap: StateDirSnapshot,
  findingByRun: ReadonlyMap<string, string>,
): RejectedAttemptEntry[] {
  const out: RejectedAttemptEntry[] = [];
  for (const rpl of snap.replays) {
    if (rpl.differentialVerdict === 'fixed') continue;
    const kind = inferLegacyEvidenceKind({
      evidenceKind: rpl.evidenceKind,
      findingId: lookupFindingId(findingByRun, rpl.runId),
      replayOutput: rpl.base.independentEvidenceOutput,
    });
    const isBehavioral = kind === 'behavioral_replay';
    const missing = missingTestImport(rpl);
    if (missing) {
      out.push({
        id: `${snap.stateLabel}:${rpl.runId}:replay-${rpl.replayId}`,
        runId: rpl.runId,
        stateLabel: snap.stateLabel,
        findingId: lookupFindingId(findingByRun, rpl.runId),
        attemptIndex: null,
        category: 'setup_blocked',
        categoryLabel: 'Blocked by Test Setup',
        status: rpl.differentialVerdict,
        rootCause: `Public tests could not load "${missing}" in the clean checkout of the original code, so they could not judge this patch. The recorded verdict "${rpl.differentialVerdict}" describes that setup failure, not the finding or the fix.`,
        costUsd: null,
        timestamp: rpl.executedAt,
        tirionSessionId: null,
        modelSteps: null,
        worktreeHead: rpl.headCommit,
      });
      continue;
    }
    out.push({
      id: `${snap.stateLabel}:${rpl.runId}:replay-${rpl.replayId}`,
      runId: rpl.runId,
      stateLabel: snap.stateLabel,
      findingId: lookupFindingId(findingByRun, rpl.runId),
      attemptIndex: null,
      category: 'replay_failed',
      categoryLabel: isBehavioral ? 'Differential Replay Rejected' : 'Static Re-check Rejected',
      status: rpl.differentialVerdict,
      rootCause: isBehavioral
        ? `Replay ${rpl.replayId} on head ${rpl.headCommit.slice(0, 12)} returned verdict "${rpl.differentialVerdict}" (base reproduced=${!rpl.base.independentEvidencePassed}, head fixed=${rpl.head.independentEvidencePassed}, public tests=${outcomeWord(publicOutcome(rpl.head))}).`
        : `Static re-check ${rpl.replayId} on head ${rpl.headCommit.slice(0, 12)} returned verdict "${rpl.differentialVerdict}" (base construct present=${!rpl.base.independentEvidencePassed}, head construct removed=${rpl.head.independentEvidencePassed}, public tests=${outcomeWord(publicOutcome(rpl.head))}).`,
      costUsd: null,
      timestamp: rpl.executedAt,
      tirionSessionId: null,
      modelSteps: null,
      worktreeHead: rpl.headCommit,
    });
  }
  return out;
}

function collectOmegaCheckpointFailures(
  snap: StateDirSnapshot,
  findingByRun: ReadonlyMap<string, string>,
): RejectedAttemptEntry[] {
  const failedRunIdsWithAttempt = new Set(
    snap.repairAttempts.filter((a) => a.attempt.status !== 'succeeded').map((a) => a.runId),
  );
  const out: RejectedAttemptEntry[] = [];
  for (const run of snap.omegaRuns) {
    const nwRunId = String(run.metadata?.nightwatchRunId ?? run.id);
    if (failedRunIdsWithAttempt.has(nwRunId)) continue;
    for (let idx = 0; idx < (run.checkpoints?.length ?? 0); idx++) {
      const cp = run.checkpoints[idx];
      if (cp.reason !== 'run:failed') continue;
      const err = typeof cp.metadata?.error === 'string' ? redactSecrets(cp.metadata.error) : '';
      if (err.includes('Differential replay verdict')) continue;
      out.push({
        id: `${snap.stateLabel}:${nwRunId}:omega-fail-${idx}`,
        runId: nwRunId,
        stateLabel: snap.stateLabel,
        findingId: lookupFindingId(findingByRun, nwRunId),
        attemptIndex: null,
        category: 'other_failure',
        categoryLabel: 'Controller Stage Failure (Recovered)',
        status: 'failed_checkpoint',
        rootCause: err || 'Omega checkpoint recorded run:failed before subsequent requeue.',
        costUsd: null,
        timestamp: cp.createdAt,
        tirionSessionId: null,
        modelSteps: null,
        worktreeHead: null,
      });
    }
  }
  return out;
}

function collectHumanDecisionFailures(
  snap: StateDirSnapshot,
  findingByRun: ReadonlyMap<string, string>,
): RejectedAttemptEntry[] {
  const out: RejectedAttemptEntry[] = [];
  for (const dec of snap.humanDecisions) {
    if (dec.action !== 'rejected' && dec.action !== 'approve_refused') continue;
    const isRejected = dec.action === 'rejected';
    out.push({
      id: `${snap.stateLabel}:${dec.runId}:decision-${dec.decisionId}`,
      runId: dec.runId,
      stateLabel: snap.stateLabel,
      findingId: lookupFindingId(findingByRun, dec.runId),
      attemptIndex: null,
      category: isRejected ? 'human_rejected' : 'approve_refused',
      categoryLabel: isRejected ? 'Human Rejected' : 'Approve Refused (Guard)',
      status: dec.action,
      rootCause: redactSecrets(dec.reason),
      costUsd: null,
      timestamp: dec.createdAt,
      tirionSessionId: null,
      modelSteps: null,
      worktreeHead: dec.headCommit,
    });
  }
  return out;
}

function collectRejectedAttempts(snapshots: readonly StateDirSnapshot[]): RejectedAttemptEntry[] {
  const entries: RejectedAttemptEntry[] = [];
  for (const snap of snapshots) {
    const findingByRun = buildFindingByRunMap(snap);
    entries.push(
      ...collectRepairAttemptFailures(snap, findingByRun),
      ...collectUnsettledReservationFailures(snap, findingByRun),
      ...collectFailedReplayEntries(snap, findingByRun),
      ...collectOmegaCheckpointFailures(snap, findingByRun),
      ...collectHumanDecisionFailures(snap, findingByRun),
    );
  }
  entries.sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''));
  return entries;
}

function evaluateApprovalEligibility(params: {
  readonly receipt: CommitBoundReceipt;
  readonly effectiveSonarGate: SonarGateResult;
  readonly receiptValid: boolean;
  readonly receiptIssues: readonly string[];
  readonly prCandidate: PrCandidateRecord | null;
  readonly latestDecision: HumanDecisionAuditRecord | null;
  readonly replay?: DifferentialReplayResult | null;
}): { readonly canApprove: boolean; readonly blockers: readonly string[] } {
  const blockers: string[] = [];

  if (!params.receiptValid) {
    blockers.push(`Receipt invalid: ${params.receiptIssues.join('; ') || 'verification failed'}`);
  }
  if (params.receipt.isFixtureRepair) {
    blockers.push('Fixture smoke repair (deterministic_test_patch) cannot be promoted to ready.');
  }
  if (params.receipt.additiveTestProvenance?.authoringMethod === 'developer_agent_authored') {
    blockers.push(
      'Developer-agent-authored additive test (developer_agent_authored) cannot be approved or published to GitHub.',
    );
  }
  const kind = params.receipt.evidenceKind ?? 'behavioral_replay';
  if (params.receipt.differentialVerdict !== 'fixed') {
    const label =
      kind === 'behavioral_replay'
        ? 'Behavioral replay'
        : kind === 'rerun_statistics'
          ? 'Rerun statistics check'
          : 'Static re-check';
    blockers.push(`${label} verdict is "${params.receipt.differentialVerdict}" (must be "fixed").`);
  }
  if (!params.receipt.protectedTestsPreserved) {
    blockers.push('Protected tests were modified or deleted.');
  }
  const publicResult = receiptPublicOutcome(params.receipt, params.replay);
  if (publicResult === 'not_run') {
    blockers.push('Public tests were not run on candidate head (not evidence of a pass).');
  } else if (publicResult === 'unknown') {
    blockers.push('Public test result is unknown (old receipt).');
  } else if (publicResult === 'fail') {
    blockers.push('Public tests did not pass on candidate head.');
  }
  const sonar = params.effectiveSonarGate;
  if (sonar.status !== 'passed' || !sonar.graphAvailable) {
    blockers.push(`Sonar PR gate is "${sonar.status}" (must be "passed").`);
  }
  if (
    !sonar.commitBound ||
    sonar.analyzedCommitSha !== params.receipt.headCommit
  ) {
    blockers.push(
      `Sonar analysis is not bound to candidate head ${params.receipt.headCommit.slice(0, 12)} (analyzed=${sonar.analyzedCommitSha?.slice(0, 12) ?? 'missing'}).`,
    );
  }
  if (!params.prCandidate || params.prCandidate.publishMode !== 'github_draft_pr' || !params.prCandidate.prNumber) {
    blockers.push('Candidate is a local staged draft without a published GitHub draft PR.');
  } else {
    if (params.prCandidate.headCommit !== params.receipt.headCommit) {
      blockers.push(
        `Stale receipt: PR record head ${params.prCandidate.headCommit.slice(0, 12)} differs from receipt head ${params.receipt.headCommit.slice(0, 12)}.`,
      );
    }
    if (params.prCandidate.prState === 'ready') {
      blockers.push('PR is already marked ready for review.');
    }
  }
  if (params.latestDecision?.action === 'approved') {
    blockers.push('Candidate was already approved.');
  }

  return { canApprove: blockers.length === 0, blockers };
}

function isLegacyProxyMinimization(min: MinimizationProvenance | null | undefined): boolean {
  if (!min) return false;
  if ((min.strategy as string) === 'binary_search_string_length') return true;
  if (
    min.seedInput === '30000' &&
    typeof min.baseObservedFailure === 'string' &&
    min.baseObservedFailure.includes('"repeatCount"') &&
    min.baseObservedFailure.includes('"threshold":10')
  ) {
    return true;
  }
  return false;
}

function buildCardMinimization(min: MinimizationProvenance | null): MorningCandidateCard['minimization'] {
  if (!min) {
    return {
      available: false,
      status: 'not_applicable',
      notApplicableReason: null,
      probeMode: null,
      strategy: null,
      seedInput: null,
      minimalInput: null,
      boundaryNeighbor: null,
      evaluationsCount: null,
      pathConfirmed: null,
      pathLinesHit: [],
      baseObservedFailure: null,
    };
  }
  if (isLegacyProxyMinimization(min)) {
    return {
      available: false,
      status: 'not_applicable',
      notApplicableReason:
        'Discarded legacy proxy-timing record (verifier 0.1.0); value was produced by a synthetic loop, not target repository code.',
      probeMode: null,
      strategy: 'not_applicable',
      seedInput: null,
      minimalInput: null,
      boundaryNeighbor: null,
      evaluationsCount: null,
      pathConfirmed: null,
      pathLinesHit: min.pathLinesHit ?? [],
      baseObservedFailure: null,
    };
  }
  if (min.status === 'not_applicable' || min.strategy === 'not_applicable') {
    return {
      available: false,
      status: 'not_applicable',
      notApplicableReason: redactSecrets(min.notApplicableReason ?? min.oracleDescription),
      probeMode: min.probeMode ?? null,
      strategy: 'not_applicable',
      seedInput: null,
      minimalInput: null,
      boundaryNeighbor: null,
      evaluationsCount: 0,
      pathConfirmed: false,
      pathLinesHit: min.pathLinesHit ?? [],
      baseObservedFailure: null,
    };
  }
  return {
    available: true,
    status: 'minimized',
    notApplicableReason: null,
    probeMode: min.probeMode ?? null,
    strategy: min.strategy,
    seedInput: min.seedInput,
    minimalInput: min.minimalInput,
    boundaryNeighbor: min.minimalBoundaryNeighbor,
    evaluationsCount: min.evaluationsCount,
    pathConfirmed: min.pathConfirmed,
    pathLinesHit: min.pathLinesHit ?? [],
    baseObservedFailure: min.baseObservedFailure ? redactSecrets(min.baseObservedFailure) : null,
  };
}

function resolvePriorityBucket(params: {
  readonly canApprove: boolean;
  readonly evidenceKind: EvidenceKind;
  readonly latestDecision: HumanDecisionAuditRecord | null;
  readonly prCandidate: PrCandidateRecord | null;
  readonly receipt: CommitBoundReceipt;
  readonly effectiveSonarGate: SonarGateResult;
  readonly publicResult: ReturnType<typeof receiptPublicOutcome>;
  readonly receiptValid: boolean;
}): { bucket: 'action_needed' | 'review_or_blocked' | 'decided'; reason: string } {
  if (params.latestDecision?.action === 'approved') {
    return { bucket: 'decided', reason: 'Approved by human — draft PR marked ready for review.' };
  }
  if (params.latestDecision?.action === 'rejected') {
    return { bucket: 'decided', reason: 'Rejected by human — PR kept in draft.' };
  }
  if (params.canApprove) {
    if (params.evidenceKind === 'behavioral_replay') {
      return {
        bucket: 'action_needed',
        reason: 'Ready for 9 AM decision: behavioral replay fixed, receipt valid, Sonar PR gate OK & SHA-bound.',
      };
    }
    if (params.evidenceKind === 'rerun_statistics') {
      return {
        bucket: 'action_needed',
        reason: 'Ready for 9 AM decision: rerun statistics passed 0 failures on candidate, receipt valid, Sonar PR gate OK & SHA-bound.',
      };
    }
    return {
      bucket: 'action_needed',
      reason: 'Ready for 9 AM decision: static re-check: flagged construct removed; public tests pass; Sonar gate OK & SHA-bound.',
    };
  }
  if (!params.receiptValid) {
    return { bucket: 'review_or_blocked', reason: 'Blocked: commit-bound receipt failed integrity check.' };
  }
  if (params.prCandidate?.publishMode === 'github_draft_pr' && !params.effectiveSonarGate.commitBound) {
    return {
      bucket: 'review_or_blocked',
      reason: 'Blocked: Sonar PR gate is not bound to this commit SHA (stays draft).',
    };
  }
  if (params.publicResult === 'not_run') {
    const sonarNote =
      params.effectiveSonarGate.status === 'passed' && params.effectiveSonarGate.commitBound
        ? `Sonar PR gate passed, ${params.effectiveSonarGate.newIssuesCount ?? 'unknown'} new issues; `
        : '';
    return {
      bucket: 'review_or_blocked',
      reason:
        params.evidenceKind === 'static_recheck'
          ? `Blocked: static re-check only; public tests not run on candidate head (${sonarNote}stays draft).`
          : `Blocked: public tests not run on candidate head (${sonarNote}stays draft).`,
    };
  }
  if (params.publicResult === 'fail') {
    return {
      bucket: 'review_or_blocked',
      reason: 'Blocked: public tests failed on candidate head (stays draft).',
    };
  }
  if (params.publicResult === 'unknown') {
    return {
      bucket: 'review_or_blocked',
      reason: 'Blocked: public test result is unknown on candidate head (stays draft).',
    };
  }
  return {
    bucket: 'review_or_blocked',
    reason: 'Local draft / Sonar unavailable — review evidence or publish before promoting.',
  };
}

function buildCandidateCard(params: {
  readonly snap: StateDirSnapshot;
  readonly receipt: CommitBoundReceipt;
  readonly useQualifiedKey: boolean;
  readonly recordedOnly: boolean;
}): MorningCandidateCard {
  const { snap, receipt } = params;
  const report = snap.reportsByRunId.get(receipt.runId);
  const prepared = snap.preparedByRunId.get(receipt.runId);
  const mirrorDir = path.join(snap.stateDir, 'mirror.git');
  const verification = verifyCommitBoundReceipt(
    receipt,
    !params.recordedOnly && fs.existsSync(mirrorDir) ? mirrorDir : undefined,
  );

  const prCandidate =
    snap.prCandidates.find((p) => p.runId === receipt.runId) ??
    report?.prCandidate ??
    snap.prCandidates.find((p) => p.idempotencyKey === receipt.prIdempotencyKey) ??
    null;

  const { gate: effectiveSonarGate } = resolveEffectiveSonarGate({
    stateDir: snap.stateDir,
    receipt,
    prCandidate,
  });

  const runReplays = snap.replays.filter((r) => r.runId === receipt.runId);
  const latestReplay = runReplays[0] ?? report?.replay ?? null;
  const evidence =
    snap.evidenceBundles.find((e) => e.runId === receipt.runId) ??
    report?.evidence ??
    prepared?.evidence ??
    null;

  const decisionHistory = snap.humanDecisions.filter(
    (d) => d.runId === receipt.runId && (d.receiptId === null || d.receiptId === receipt.receiptId),
  );
  const latestFinalDecision =
    decisionHistory.find((d) => d.action === 'approved' || d.action === 'rejected') ?? null;

  const finding = report?.analysis?.selectedFinding ?? prepared?.analysis?.selectedFinding;
  const min = evidence?.minimization ?? report?.evidence?.minimization ?? null;
  const diffSize = parseDiffStatSummary(report?.repair?.diffStat);
  const parsedPub = parsePublicTestsSummary(latestReplay?.head.publicTestsSummary);
  const publicResult = latestReplay ? publicOutcome(latestReplay.head) : receiptPublicOutcome(receipt);

  const testFiles = Array.from(
    new Set([
      ...(finding?.targetTestFile ? [finding.targetTestFile] : []),
      ...(report?.analysis?.publicTestCoverage?.map((c) => c.testFile) ??
        prepared?.analysis?.publicTestCoverage?.map((c) => c.testFile) ??
        []),
    ]),
  );

  const approvalEligibility = evaluateApprovalEligibility({
    replay: latestReplay,
    receipt,
    effectiveSonarGate,
    receiptValid: verification.valid,
    receiptIssues: verification.issues,
    prCandidate,
    latestDecision: latestFinalDecision,
  });

  const evidenceKind = inferLegacyEvidenceKind({
    evidenceKind: receipt.evidenceKind ?? latestReplay?.evidenceKind ?? evidence?.evidenceKind,
    ruleId: finding?.ruleId ?? min?.ruleId ?? null,
    findingId: finding?.findingId ?? receipt.findingId,
    replayOutput: latestReplay?.base.independentEvidenceOutput ?? null,
  });

  const priority = resolvePriorityBucket({
    canApprove: approvalEligibility.canApprove,
    evidenceKind,
    latestDecision: latestFinalDecision,
    prCandidate,
    receipt,
    effectiveSonarGate,
    publicResult,
    receiptValid: verification.valid,
  });

  const candidateKey = params.useQualifiedKey
    ? `${snap.stateLabel}__${receipt.runId}`
    : receipt.runId;

  const headMatchesSonar = effectiveSonarGate.analyzedCommitSha
    ? effectiveSonarGate.analyzedCommitSha === receipt.headCommit
    : null;

  let baseEvidencePassed: boolean | null = null;
  if (latestReplay) {
    baseEvidencePassed = latestReplay.base.independentEvidencePassed;
  } else if (evidenceKind === 'behavioral_replay') {
    baseEvidencePassed = !receipt.baseReproducedDefect;
  }

  const workLane =
    receipt.workLane ?? latestReplay?.workLane ?? evidence?.workLane ?? finding?.workLane ?? null;
  const additiveTestProvenance =
    receipt.additiveTestProvenance ??
    latestReplay?.additiveTestProvenance ??
    evidence?.additiveTestProvenance ??
    finding?.additiveTestProvenance ??
    null;
  const rerunStatistics =
    receipt.rerunStatistics ??
    latestReplay?.rerunStatistics ??
    evidence?.rerunStatistics ??
    null;
  const isFixtureRepair = Boolean(
    receipt.isFixtureRepair ||
      report?.repair?.attempts?.some((a) => a.usage?.provider === 'deterministic_test_patch'),
  );

  return {
    candidateKey,
    runId: receipt.runId,
    stateDir: snap.stateDir,
    stateLabel: snap.stateLabel,
    priorityRank: 0,
    priorityBucket: priority.bucket,
    priorityReason: priority.reason,
    evidenceKind,
    workLane,
    isFixtureRepair,
    additiveTestProvenance,
    rerunStatistics,
    supersededByRunId: null,
    finding: {
      findingId: finding?.findingId ?? receipt.findingId,
      ruleId: finding?.ruleId ?? null,
      source: finding?.source ?? report?.analysis?.source ?? prepared?.analysis?.source ?? null,
      file: finding?.file ?? null,
      line: finding?.line ?? null,
      symbol: finding?.symbol ?? null,
      title: finding?.title ?? null,
      severity: finding?.severity ?? null,
      sonarIssueKey: finding?.sonarIssueKey ?? null,
      relatedIssueCount: finding?.relatedSonarIssueKeys?.length ?? 0,
      sonarIssueUrl: finding?.sonarIssueUrl ?? null,
    },
    minimization: buildCardMinimization(min),
    replay: {
      available: latestReplay !== null,
      replayId: latestReplay?.replayId ?? null,
      executedAt: latestReplay?.executedAt ?? null,
      historyCount: runReplays.length || (report?.replayHistory?.length ?? 0),
      verdict: latestReplay?.differentialVerdict ?? receipt.differentialVerdict,
      baseCommit: latestReplay?.baseCommit ?? receipt.baseCommit,
      headCommit: latestReplay?.headCommit ?? receipt.headCommit,
      baseEvidencePassed,
      baseExitCode: latestReplay?.base.independentEvidenceExitCode ?? null,
      baseDurationMs: latestReplay?.base.durationMs ?? null,
      headEvidencePassed: latestReplay ? latestReplay.head.independentEvidencePassed : receipt.headFixedDefect,
      headExitCode: latestReplay?.head.independentEvidenceExitCode ?? null,
      headDurationMs: latestReplay?.head.durationMs ?? null,
    },
    publicTests: {
      available: latestReplay !== null,
      passed: publicResult === 'pass',
      outcome: publicResult,
      testFiles,
      summaryExcerpt: parsedPub.excerpt,
      parsedPassedCount: parsedPub.passedCount,
      parsedFailedCount: parsedPub.failedCount,
      protectedPreserved: latestReplay?.protectedTestsAudit.passed ?? receipt.protectedTestsPreserved,
      preExistingCount: latestReplay?.protectedTestsAudit.preExistingCount ?? null,
      additiveCount:
        latestReplay?.protectedTestsAudit.additiveTestFiles.length ?? receipt.additiveTestFiles.length,
    },
    sonarGate: {
      status: effectiveSonarGate.status,
      graphAvailable: effectiveSonarGate.graphAvailable,
      commitBound: effectiveSonarGate.commitBound,
      qualityGateStatus: effectiveSonarGate.qualityGateStatus,
      newIssuesCount: effectiveSonarGate.newIssuesCount ?? null,
      expectedHeadCommit: effectiveSonarGate.expectedHeadCommit,
      analyzedCommitSha: effectiveSonarGate.analyzedCommitSha,
      pullRequestKey: effectiveSonarGate.pullRequestKey,
      analysisDate: effectiveSonarGate.analysisDate ?? null,
      reason: redactSecrets(effectiveSonarGate.reason),
    },
    receipt: {
      receiptId: receipt.receiptId,
      omegaProofReceiptId: receipt.omegaProofReceiptId,
      verifierVersion: receipt.verifierVersion,
      baseCommit: receipt.baseCommit,
      headCommit: receipt.headCommit,
      evidenceSha256: receipt.evidenceSha256,
      patchSha256: receipt.patchSha256,
      receiptDigest: receipt.receiptDigest,
      issuedAt: receipt.issuedAt,
      digestValid: verification.digestValid,
      commitsPresent: params.recordedOnly ? null : verification.commitsPresent,
      valid: verification.valid,
      issues: verification.issues,
      headMatchesSonar,
    },
    diffSize,
    pr: {
      available: prCandidate !== null,
      idempotencyKey: prCandidate?.idempotencyKey ?? receipt.prIdempotencyKey,
      publishMode: prCandidate?.publishMode ?? null,
      prState: prCandidate?.prState ?? receipt.prState,
      prNumber: prCandidate?.prNumber ?? null,
      prUrl: prCandidate?.prUrl ?? null,
      repoFullName: prCandidate?.repoFullName ?? null,
      branchName: prCandidate?.branchName ?? null,
      headCommit: prCandidate?.headCommit ?? receipt.headCommit,
      reconciled: prCandidate?.reconciled ?? null,
    },
    spendUsd: receipt.spendSummary?.totalSettledUsd ?? null,
    attemptsUsed: receipt.spendSummary?.attemptsUsed ?? null,
    approvalEligibility,
    latestDecision: latestFinalDecision,
    decisionHistory,
  };
}

function sortAndRankDecisionQueue(cards: MorningCandidateCard[]): MorningCandidateCard[] {
  const bucketWeight = (b: MorningCandidateCard['priorityBucket']): number => {
    if (b === 'action_needed') return 0;
    if (b === 'review_or_blocked') return 1;
    return 2;
  };

  // Detect superseded candidates for the same (findingId, baseCommit)
  const bestByFindingBase = new Map<string, MorningCandidateCard>();
  for (const card of cards) {
    const key = `${card.finding.findingId}::${card.receipt.baseCommit}`;
    const current = bestByFindingBase.get(key);
    if (!current) {
      bestByFindingBase.set(key, card);
      continue;
    }
    const cardScore =
      (card.approvalEligibility.canApprove ? 100 : 0) +
      (card.pr.publishMode === 'github_draft_pr' ? 20 : 0) +
      (card.sonarGate.commitBound ? 30 : 0);
    const currentScore =
      (current.approvalEligibility.canApprove ? 100 : 0) +
      (current.pr.publishMode === 'github_draft_pr' ? 20 : 0) +
      (current.sonarGate.commitBound ? 30 : 0);
    if (
      cardScore > currentScore ||
      (cardScore === currentScore && card.receipt.issuedAt > current.receipt.issuedAt)
    ) {
      bestByFindingBase.set(key, card);
    }
  }

  const annotated = cards.map((card) => {
    const key = `${card.finding.findingId}::${card.receipt.baseCommit}`;
    const best = bestByFindingBase.get(key);
    if (best && best.candidateKey !== card.candidateKey) {
      return {
        ...card,
        supersededByRunId: best.runId,
      };
    }
    return card;
  });

  annotated.sort((a, b) => {
    const bw = bucketWeight(a.priorityBucket) - bucketWeight(b.priorityBucket);
    if (bw !== 0) return bw;
    const supA = a.supersededByRunId ? 1 : 0;
    const supB = b.supersededByRunId ? 1 : 0;
    if (supA !== supB) return supA - supB;
    const ghA = a.pr.publishMode === 'github_draft_pr' ? 0 : 1;
    const ghB = b.pr.publishMode === 'github_draft_pr' ? 0 : 1;
    if (ghA !== ghB) return ghA - ghB;
    return b.receipt.issuedAt.localeCompare(a.receipt.issuedAt);
  });

  return annotated.map((card, index) => ({
    ...card,
    priorityRank: index + 1,
  }));
}

/**
 * Builds the 9 AM Morning Report strictly from real SQLite ledgers, Omega durable runs,
 * frozen evidence bundles, report artifacts, and optional SonarCloud scout ranking JSON.
 * Never fabricates missing data.
 */
export async function buildMorningReport(
  options: MorningReportBuildOptions,
): Promise<MorningReportData> {
  const uniqueDirs = Array.from(
    new Set([path.resolve(options.stateDir), ...(options.extraStateDirs ?? []).map((d) => path.resolve(d))]),
  );

  const recordedOnly = options.recordedOnly === true;
  const snapshots = await Promise.all(uniqueDirs.map((d) => loadStateDirSnapshot(d, recordedOnly)));

  // Determine whether any runId appears in multiple state dirs
  const runIdCounts = new Map<string, number>();
  for (const snap of snapshots) {
    for (const rcpt of snap.receipts) {
      runIdCounts.set(rcpt.runId, (runIdCounts.get(rcpt.runId) ?? 0) + 1);
    }
  }

  const rawCards: MorningCandidateCard[] = [];
  for (const snap of snapshots) {
    for (const receipt of snap.receipts) {
      const duplicate = (runIdCounts.get(receipt.runId) ?? 0) > 1;
      rawCards.push(
        buildCandidateCard({
          snap,
          receipt,
          useQualifiedKey: duplicate,
          recordedOnly,
        }),
      );
    }
  }

  const decisionQueue = sortAndRankDecisionQueue(rawCards);
  const rejectedAttempts = collectRejectedAttempts(snapshots);
  const flakyDiagnoses = snapshots
    .flatMap((s) => s.flakyDiagnoses)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const distinctRuns = new Set<string>();
  for (const snap of snapshots) {
    for (const run of snap.omegaRuns) {
      distinctRuns.add(
        `${snap.stateLabel}:${normalizeLogicalRunId(String(run.metadata?.nightwatchRunId ?? run.id))}`,
      );
    }
    for (const ev of snap.evidenceBundles) {
      distinctRuns.add(`${snap.stateLabel}:${normalizeLogicalRunId(ev.runId)}`);
    }
    for (const rcpt of snap.receipts) {
      distinctRuns.add(`${snap.stateLabel}:${normalizeLogicalRunId(rcpt.runId)}`);
    }
    for (const att of snap.repairAttempts) {
      distinctRuns.add(`${snap.stateLabel}:${normalizeLogicalRunId(att.runId)}`);
    }
    for (const res of snap.spendReservations) {
      distinctRuns.add(`${snap.stateLabel}:${normalizeLogicalRunId(res.runId)}`);
    }
  }

  const verifiedCards = decisionQueue.filter((c) => c.replay.verdict === 'fixed' && c.receipt.valid);
  const verifiedRunKeys = new Set(
    verifiedCards.map((c) => `${c.stateLabel}:${normalizeLogicalRunId(c.runId)}`),
  );
  const verifiedRuns = verifiedRunKeys.size;
  const failedOrIncompleteRuns = Math.max(0, distinctRuns.size - verifiedRuns);

  const shiftWindow = collectShiftWindow(snapshots, options.crewEndedAtMs);
  const repairWindow = collectRepairWindow(snapshots);
  const hasSeparateRepairWindow =
    repairWindow.startedAt !== null &&
    repairWindow.endedAt !== null &&
    (repairWindow.startedAt !== shiftWindow.startedAt ||
      repairWindow.endedAt !== shiftWindow.endedAt ||
      repairWindow.durationMs !== shiftWindow.durationMs);
  const scheduler = collectSchedulerSummary(snapshots);
  const shiftSummary: ShiftSummary = {
    isShift: snapshots.some((s) => s.crewRun !== null || s.latestShiftRun !== null),
    shiftWindow,
    ...(hasSeparateRepairWindow ? { repairWindow } : {}),
    scout: loadScoutSummary(snapshots, options.scoutRankingPath),
    counts: {
      attemptedRuns: distinctRuns.size,
      verifiedRuns,
      failedOrIncompleteRuns,
      verifiedCandidates: verifiedCards.length,
      behavioralReplayCandidates: decisionQueue.filter((c) => c.evidenceKind === 'behavioral_replay').length,
      staticRecheckCandidates: decisionQueue.filter((c) => c.evidenceKind === 'static_recheck').length,
      rerunStatisticsCandidates: decisionQueue.filter((c) => c.evidenceKind === 'rerun_statistics').length,
      flakyDiagnosesCount: flakyDiagnoses.length,
      readyForApproval: decisionQueue.filter((c) => c.priorityBucket === 'action_needed').length,
      needsReviewOrBlocked: decisionQueue.filter((c) => c.priorityBucket === 'review_or_blocked')
        .length,
      failureEventsCount: rejectedAttempts.length,
      humanApproved: decisionQueue.filter((c) => c.latestDecision?.action === 'approved').length,
      humanRejected: decisionQueue.filter((c) => c.latestDecision?.action === 'rejected').length,
    },
    spend: collectSpendSummary(snapshots, options.shiftBudgetCapUsd),
    recoveries: collectRecoveries(snapshots),
    ...(scheduler ? { scheduler } : {}),
    stateSources: snapshots.map((s) => s.stateLabel),
  };

  const extra = loadMorningDriftAndTime(path.resolve(options.stateDir), shiftWindow.durationMs);
  const reviewNotes = options.reviewNotes ?? [];
  const attention = buildMorningAttention({
    decisionQueue,
    rejectedAttempts,
    reviewNotes,
    shiftSummary,
    ...(extra.drift ? { drift: extra.drift } : {}),
    ...(extra.watchFlaky ? { watchFlaky: extra.watchFlaky } : {}),
  });
  return {
    schemaVersion: 1,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    shiftSummary,
    decisionQueue,
    flakyDiagnoses,
    rejectedAttempts,
    attention,
    ...(reviewNotes.length > 0 ? { reviewNotes } : {}),
    ...(extra.drift ? { drift: extra.drift } : {}),
    ...(extra.timeAccounting ? { timeAccounting: extra.timeAccounting } : {}),
    ...(extra.watchFlaky ? { watchFlaky: extra.watchFlaky } : {}),
  };
}

export interface ApproveCandidateParams {
  readonly stateDir: string;
  readonly runId: string;
  readonly confirm: boolean;
  readonly expectedHeadCommit?: string;
  readonly note?: string;
  readonly actor?: string;
  readonly allowedRepos?: ReadonlySet<string>;
  readonly prHeadFetcher?: (params: {
    readonly repoFullName: string;
    readonly prNumber: number;
    readonly allowedRepos?: ReadonlySet<string>;
    readonly cwd?: string;
  }) => GitHubPrHeadState;
  readonly promotePr?: typeof promoteGitHubDraftPrIfReady;
  readonly cwd?: string;
}

export type ApproveCandidateResult =
  | {
      readonly ok: true;
      readonly statusCode: 200;
      readonly decision: HumanDecisionAuditRecord;
      readonly prState: 'ready';
      readonly prUrl: string;
      readonly prNumber: number;
    }
  | {
      readonly ok: false;
      readonly statusCode: 400 | 404 | 409;
      readonly error: string;
      readonly blockers: readonly string[];
      readonly decision?: HumanDecisionAuditRecord;
    };

function collectApprovePrecheckBlockers(params: {
  readonly resolvedState: string;
  readonly receipt: CommitBoundReceipt;
  readonly prCandidate: PrCandidateRecord | null;
  readonly expectedHeadCommit?: string;
  readonly replay?: DifferentialReplayResult | null;
}): string[] {
  const mirrorDir = path.join(params.resolvedState, 'mirror.git');
  const verification = verifyCommitBoundReceipt(
    params.receipt,
    fs.existsSync(mirrorDir) ? mirrorDir : undefined,
  );
  const blockers: string[] = [];

  if (!verification.valid) {
    blockers.push(`Receipt integrity invalid: ${verification.issues.join('; ')}`);
  }
  if (params.expectedHeadCommit && params.expectedHeadCommit !== params.receipt.headCommit) {
    blockers.push(
      `Stale receipt: expected head ${params.expectedHeadCommit.slice(0, 12)} does not match receipt head ${params.receipt.headCommit.slice(0, 12)}.`,
    );
  }
  const isBehavioral = (params.receipt.evidenceKind ?? 'behavioral_replay') === 'behavioral_replay';
  if (params.receipt.differentialVerdict !== 'fixed') {
    blockers.push(
      `${isBehavioral ? 'Behavioral replay' : 'Static re-check'} verdict is "${params.receipt.differentialVerdict}" (must be "fixed").`,
    );
  }
  const publicResult = receiptPublicOutcome(params.receipt, params.replay);
  if (!params.receipt.protectedTestsPreserved || publicResult !== 'pass') {
    blockers.push(
      publicResult === 'not_run'
        ? 'Public tests were not run.'
        : publicResult === 'unknown'
          ? 'Public test result is unknown (old receipt).'
        : 'Protected tests or public tests did not pass.',
    );
  }
  const { gate: sonar } = resolveEffectiveSonarGate({
    stateDir: params.resolvedState,
    receipt: params.receipt,
    prCandidate: params.prCandidate,
  });
  if (
    sonar.status !== 'passed' ||
    !sonar.graphAvailable ||
    !sonar.commitBound ||
    sonar.analyzedCommitSha !== params.receipt.headCommit
  ) {
    blockers.push('Sonar PR gate is not passed and bound to candidate headCommit.');
  }
  if (
    !params.prCandidate ||
    params.prCandidate.publishMode !== 'github_draft_pr' ||
    !params.prCandidate.repoFullName ||
    !params.prCandidate.prNumber
  ) {
    blockers.push('No published GitHub draft PR associated with this candidate.');
  } else if (params.prCandidate.headCommit !== params.receipt.headCommit) {
    blockers.push(
      `Stale receipt: ledger PR head ${params.prCandidate.headCommit.slice(0, 12)} differs from receipt head ${params.receipt.headCommit.slice(0, 12)}.`,
    );
  }
  return blockers;
}

/**
 * Controller-only Approve action for the 9 AM Morning Report.
 * Marks a draft PR ready for review (NEVER merges).
 * Requires explicit confirmation, verifies receipt cryptographic integrity + Sonar SHA binding,
 * checks live PR head SHA against receipt.headCommit, refuses stale receipts, and audits every outcome.
 */
export function approveMorningCandidate(params: ApproveCandidateParams): ApproveCandidateResult {
  if (params.confirm !== true) {
    return {
      ok: false,
      statusCode: 400,
      error: 'Explicit confirmation (confirm: true) is required before approving a candidate.',
      blockers: ['Missing explicit confirmation.'],
    };
  }

  const resolvedState = path.resolve(params.stateDir);
  const ledger = new NightwatchLedgerStore(path.join(resolvedState, 'nightwatch-ledger.sqlite'));

  try {
    const receipt = ledger.getReceiptByRun(params.runId);
    if (!receipt) {
      return {
        ok: false,
        statusCode: 404,
        error: `No commit-bound receipt found for runId "${params.runId}".`,
        blockers: ['Receipt not found.'],
      };
    }

    const prCandidate =
      ledger.listPrCandidates().find((p) => p.runId === params.runId) ??
      ledger.listPrCandidates().find((p) => p.idempotencyKey === receipt.prIdempotencyKey) ??
      null;

    const refuse = (
      reason: string,
      blockers: readonly string[],
      observedRemoteHead: string | null = null,
    ): ApproveCandidateResult => {
      const decision = ledger.recordHumanDecision({
        runId: params.runId,
        receiptId: receipt.receiptId,
        prIdempotencyKey: prCandidate?.idempotencyKey ?? receipt.prIdempotencyKey,
        action: 'approve_refused',
        reason,
        headCommit: receipt.headCommit,
        observedRemoteHead,
        prUrl: prCandidate?.prUrl ?? null,
        prNumber: prCandidate?.prNumber ?? null,
        actor: params.actor ?? 'human',
      });
      return {
        ok: false,
        statusCode: 409,
        error: reason,
        blockers,
        decision,
      };
    };

    const blockers = collectApprovePrecheckBlockers({
      resolvedState,
      receipt,
      prCandidate,
      expectedHeadCommit: params.expectedHeadCommit,
      replay: ledger.listReplays(params.runId)[0] ?? null,
    });
    if (blockers.length > 0) {
      return refuse(blockers.join(' '), blockers);
    }

    // Live check: confirm PR's current head SHA matches receipt.headCommit (fail closed on stale receipt!)
    const fetchHead = params.prHeadFetcher ?? fetchGitHubPrHeadState;
    const remoteState = fetchHead({
      repoFullName: prCandidate!.repoFullName!,
      prNumber: prCandidate!.prNumber!,
      allowedRepos: params.allowedRepos,
      cwd: params.cwd,
    });

    if (remoteState.state.toUpperCase() !== 'OPEN') {
      const msg = `Refused: PR #${remoteState.prNumber} is not OPEN (state=${remoteState.state}).`;
      return refuse(msg, [msg], remoteState.headRefOid);
    }

    if (remoteState.headRefOid !== receipt.headCommit) {
      const msg = `Stale receipt refused: PR #${remoteState.prNumber} current head SHA ${remoteState.headRefOid.slice(0, 12)} does not match receipt head SHA ${receipt.headCommit.slice(0, 12)}. Re-verify before approving.`;
      return refuse(msg, [msg], remoteState.headRefOid);
    }

    if (!remoteState.isDraft) {
      const msg = `PR #${remoteState.prNumber} is already marked ready for review.`;
      return refuse(msg, [msg], remoteState.headRefOid);
    }

    const promote = params.promotePr ?? promoteGitHubDraftPrIfReady;
    const promo = promote({
      repoFullName: prCandidate!.repoFullName!,
      prNumber: prCandidate!.prNumber!,
      readiness: { ready: true, blockers: [] },
      allowedRepos: params.allowedRepos,
      cwd: params.cwd,
    });
    if (!promo.promoted) {
      return refuse(promo.reason, [promo.reason], remoteState.headRefOid);
    }

    ledger.updatePrCandidateEvaluation(prCandidate!.idempotencyKey, {
      prState: 'ready',
      sonarStatus: receipt.sonarGate.status,
    });

    const reasonText =
      params.note?.trim() ||
      `Approved via Morning Report: marked draft PR #${remoteState.prNumber} ready for review (never merged).`;

    const decision = ledger.recordHumanDecision({
      runId: params.runId,
      receiptId: receipt.receiptId,
      prIdempotencyKey: prCandidate!.idempotencyKey,
      action: 'approved',
      reason: redactSecrets(reasonText),
      headCommit: receipt.headCommit,
      observedRemoteHead: remoteState.headRefOid,
      prUrl: remoteState.prUrl,
      prNumber: remoteState.prNumber,
      actor: params.actor ?? 'human',
    });

    return {
      ok: true,
      statusCode: 200,
      decision,
      prState: 'ready',
      prUrl: remoteState.prUrl,
      prNumber: remoteState.prNumber,
    };
  } finally {
    ledger.close();
  }
}

export interface RejectCandidateParams {
  readonly stateDir: string;
  readonly runId: string;
  readonly reason: string;
  readonly actor?: string;
}

export type RejectCandidateResult =
  | {
      readonly ok: true;
      readonly statusCode: 200;
      readonly decision: HumanDecisionAuditRecord;
      readonly prState: 'draft' | 'ready';
    }
  | {
      readonly ok: false;
      readonly statusCode: 400 | 404;
      readonly error: string;
    };

/**
 * Controller-only Reject action for the 9 AM Morning Report.
 * Records the human rejection reason in the SQLite audit ledger; PR stays draft and GitHub is untouched.
 */
export function rejectMorningCandidate(params: RejectCandidateParams): RejectCandidateResult {
  const cleanReason = redactSecrets(params.reason ?? '').trim();
  if (!cleanReason) {
    return {
      ok: false,
      statusCode: 400,
      error: 'A non-empty rejection reason is required.',
    };
  }

  const resolvedState = path.resolve(params.stateDir);
  const ledger = new NightwatchLedgerStore(path.join(resolvedState, 'nightwatch-ledger.sqlite'));

  try {
    const receipt = ledger.getReceiptByRun(params.runId) ?? null;
    const prCandidate =
      ledger.listPrCandidates().find((p) => p.runId === params.runId) ??
      (receipt
        ? ledger.listPrCandidates().find((p) => p.idempotencyKey === receipt.prIdempotencyKey)
        : undefined) ??
      null;

    if (!receipt && !prCandidate) {
      return {
        ok: false,
        statusCode: 404,
        error: `No candidate found for runId "${params.runId}".`,
      };
    }

    const decision = ledger.recordHumanDecision({
      runId: params.runId,
      receiptId: receipt?.receiptId ?? null,
      prIdempotencyKey: prCandidate?.idempotencyKey ?? receipt?.prIdempotencyKey ?? null,
      action: 'rejected',
      reason: cleanReason,
      headCommit: receipt?.headCommit ?? prCandidate?.headCommit ?? null,
      observedRemoteHead: null,
      prUrl: prCandidate?.prUrl ?? null,
      prNumber: prCandidate?.prNumber ?? null,
      actor: params.actor ?? 'human',
    });

    return {
      ok: true,
      statusCode: 200,
      decision,
      prState: prCandidate?.prState ?? receipt?.prState ?? 'draft',
    };
  } finally {
    ledger.close();
  }
}

/**
 * Strips absolute local filesystem paths (`stateDir`) before serializing to static export or external API.
 */
export function sanitizeMorningReportForExport(data: MorningReportData): MorningReportData {
  return {
    ...data,
    decisionQueue: data.decisionQueue.map((c) => ({
      ...c,
      stateDir: '',
      additiveTestProvenance: c.additiveTestProvenance
        ? {
            ...c.additiveTestProvenance,
            frozenTestPath: typeof c.additiveTestProvenance.frozenTestPath === 'string'
              ? path.basename(c.additiveTestProvenance.frozenTestPath)
              : '',
          }
        : c.additiveTestProvenance,
    })),
    flakyDiagnoses: data.flakyDiagnoses.map((d) => ({
      ...d,
      diagnosisMarkdownPath: d.diagnosisMarkdownPath ? path.basename(d.diagnosisMarkdownPath) : null,
    })),
  };
}
