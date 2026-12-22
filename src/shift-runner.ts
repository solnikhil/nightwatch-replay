import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveExecutable } from './executable-resolver.js';
import {
  findMatchingOpenPrForFinding,
  listOpenGitHubPrs,
  type OpenGitHubPrInfo,
} from './github-publisher.js';
import { redactSecrets, sha256String } from './isolation.js';
import {
  DEFAULT_FLAKY_CANDIDATE_RERUNS,
  DEFAULT_FLAKY_DETECTION_RUNS,
  DEFAULT_UMAMI_FLAKY_CANDIDATE_SUITES,
  buildFlakyTestFinding,
  buildRerunStatisticsEvidence,
  detectFlakySuite,
  diagnoseFlakySuite,
} from './lane-b-flaky-test.js';
import { BudgetExceededError, NightwatchLedgerStore } from './ledger-store.js';
import { exportMorningReportArtifacts } from './morning-report-html.js';
import { OmegaCheckpointEngine } from './omega-checkpoints.js';
import { acquireControllerLock, runNightwatchPipeline } from './pipeline.js';
import {
  classifyGitHubRateLimitError,
  classifyProviderLimitError,
  computeBackoffMs,
  interruptibleSleep,
} from './rate-limit.js';
import { fetchSonarOpenIssues, rankAllSonarIssues } from './sonar-scout.js';
import {
  evaluateSpendPacing,
  parseDurationMs,
  type SpendPacingEvaluation,
} from './spend-pacing.js';
import type {
  AnalysisResult,
  FindingSource,
  FlakyDiagnosisRecord,
  PipelineConfig,
  PipelineRunSummary,
  PublishTargetMode,
  ShiftHeartbeatRecord,
  ShiftPhase,
  ShiftRunRecord,
  ShiftStatus,
  SonarFullRankingReport,
  SonarScoutCandidate,
  StaticFinding,
  TaskStateRecord,
  WorkLane,
} from './types.js';
import { analyzeUmamiRepository, mapPublicTestCoverage } from './umami-analyzer.js';
import { isProcessAlive, ProcessTreeRegistry, terminateProcessTree } from './win-process-tree.js';
import type { DriftFetchFn } from './drift-command.js';
import { exportRunsDir } from './runs-export.js';
import { ShiftExtras, type ShiftExtrasOptions, type TimeAccounting } from './watch-shift.js';

export interface ShiftConfig {
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly duration: string | number;
  readonly budgetUsd: number;
  readonly shiftId?: string;
  readonly perSessionCapUsd?: number;
  readonly maxAttemptsPerTurn?: number;
  readonly maxTaskFailures?: number;
  readonly maxModelRequests?: number;
  readonly attemptTimeoutSec?: number;
  readonly taskTimeoutSec?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly stopFilePath?: string;
  readonly findingSource?: FindingSource;
  readonly publishMode?: PublishTargetMode;
  readonly sonarHostUrl?: string;
  readonly sonarProjectKey?: string;
  readonly sonarBranch?: string;
  readonly sonarToken?: string;
  readonly scoutRankingPath?: string;
  readonly githubPublishRepo?: string;
  readonly githubBaseBranch?: string;
  readonly sonarPollAttempts?: number;
  readonly sonarPollIntervalMs?: number;
  readonly sonarInitialDelayMs?: number;
  readonly tirionModel?: string;
  readonly tirionProviderProfile?: string;
  readonly repairDriver?: 'tirion' | 'deterministic_test_patch';
  readonly allowFixtureSmokeMode?: boolean;
  readonly lanes?: readonly WorkLane[];
  readonly laneSchedule?: 'interleaved' | 'priority';
  readonly flakySuites?: readonly string[];
  readonly flakyRuns?: number;
  readonly flakyCandidateRuns?: number;
  readonly flakyTzVariants?: readonly string[];
  readonly preferredSonarRule?: string;
  readonly preferredTargetFile?: string;
  readonly tailReserveMs?: number;
  readonly minLaunchWindowMs?: number;
  readonly maxProviderCapRetries?: number;
  readonly maxTasks?: number;
  /** Drift lane: enabled when receipts, upstream URL and upstream ref are all given. */
  readonly driftReceiptDirs?: readonly string[];
  readonly driftUpstreamUrl?: string;
  readonly driftUpstreamRef?: string;
  readonly driftFetch?: DriftFetchFn;
  /** Stay on shift until the deadline when no other work is left. */
  readonly watch?: boolean;
  readonly watchIntervalMin?: number;
  /** Trials per rotating flaky round in watch mode. */
  readonly watchRoundRuns?: number;
  readonly watchTrialRunner?: ShiftExtrasOptions['trialRunner'];
  /** Export the run log, a summary and the Morning Report here at shift end. */
  readonly runsDir?: string;
  readonly installSignalHandlers?: boolean;
  readonly fetchImpl?: typeof fetch;
  /** Dependency-injection hooks for deterministic unit tests. */
  readonly pipelineRunner?: (config: PipelineConfig) => Promise<PipelineRunSummary>;
  readonly flakyDetector?: typeof detectFlakySuite;
  readonly flakyDiagnoser?: typeof diagnoseFlakySuite;
  readonly scoutLoader?: (params: {
    repoRoot: string;
    hostUrl: string;
    projectKey: string;
    branch?: string;
    token?: string;
    signal?: AbortSignal;
  }) => Promise<SonarFullRankingReport>;
  readonly openPrsLoader?: (repoFullName: string) => OpenGitHubPrInfo[];
  readonly nowFn?: () => number;
  readonly sleepImpl?: typeof interruptibleSleep;
}

export interface ShiftRunResult {
  readonly shift: ShiftRunRecord;
  readonly heartbeat: ShiftHeartbeatRecord;
  readonly spend: {
    readonly budgetCapUsd: number;
    readonly perSessionCapUsd: number;
    readonly totalSettledUsd: number;
    readonly totalReservedUsd: number;
    readonly activeUnsettledUsd: number;
    readonly committedUsd: number;
    readonly remainingUsd: number;
  };
  readonly quarantinedTasks: readonly TaskStateRecord[];
  readonly reusedExistingPrs: readonly TaskStateRecord[];
  readonly orphanedWorkersCleaned: number;
  readonly resumedIncompleteRuns: number;
  readonly timeAccounting: TimeAccounting;
  readonly runsExportPaths: readonly string[];
  readonly shiftLogPath: string;
  readonly morningReportHtmlPath: string;
  readonly morningReportJsonPath: string;
}

const DEFAULT_PER_SESSION_CAP_USD = 0.35;
const DEFAULT_MAX_TASK_FAILURES = 2;
const DEFAULT_BACKOFF_BASE_MS = 15_000;
const DEFAULT_BACKOFF_MAX_MS = 300_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_TASK_TIMEOUT_SEC = 420;
const DEFAULT_ATTEMPT_TIMEOUT_SEC = 120;
const DEFAULT_MAX_PROVIDER_CAP_RETRIES = 2;

function slugifySegment(raw: string, maxLen: number): string {
  const dashed = raw.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-');
  let start = 0;
  let end = dashed.length;
  while (start < end && dashed[start] === '-') start += 1;
  while (end > start && dashed[end - 1] === '-') end -= 1;
  const cleaned = dashed.slice(start, end);
  return (cleaned || 'item').slice(0, maxLen);
}

/**
 * Derives a deterministic, URL- and filesystem-safe task ID for a finding so
 * worktrees (`worktrees/<taskId>`) and branches (`nightwatch/<taskId>`) stay
 * deterministic across crash/resume cycles and distinct per task.
 */
export function deriveDeterministicTaskId(finding: StaticFinding): string {
  const ruleShort = slugifySegment(finding.ruleId.replace(/^typescript:/i, ''), 12);
  const fileBase = slugifySegment(path.posix.basename(finding.file, path.posix.extname(finding.file)), 20);
  const symbolShort = slugifySegment(finding.symbol === '<module>' ? 'mod' : finding.symbol, 20);
  const hash8 = sha256String(finding.fingerprint).slice(0, 8);
  return `crew-${ruleShort}-${fileBase}-${symbolShort}-${hash8}`;
}

function readStopFileReason(stopFilePath: string): string | null {
  if (!fs.existsSync(stopFilePath)) return null;
  try {
    const content = redactSecrets(fs.readFileSync(stopFilePath, 'utf8')).trim();
    return content ? `stop_file: ${content.slice(0, 200)}` : 'stop_file: STOP file present';
  } catch {
    return 'stop_file: STOP file detected';
  }
}

function appendShiftLog(logPath: string, entry: Record<string, unknown>): void {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const line = redactSecrets(
      JSON.stringify({ ts: new Date().toISOString(), ...entry }),
    );
    fs.appendFileSync(logPath, `${line}\n`, 'utf8');
  } catch {
    // best-effort logging must never crash the shift
  }
}

function resolveGitHeadCommit(repoRoot: string): string {
  return execFileSync(resolveExecutable('git'), ['-C', path.resolve(repoRoot), 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

function buildAnalysisForCandidate(params: {
  readonly repoRoot: string;
  readonly baseCommit: string;
  readonly fullReport: SonarFullRankingReport;
  readonly candidate: SonarScoutCandidate;
}): AnalysisResult {
  const { repoRoot, baseCommit, fullReport, candidate } = params;
  const targetBase = path.basename(candidate.finding.file, path.extname(candidate.finding.file));
  const publicTestCoverage = mapPublicTestCoverage(repoRoot, targetBase, candidate.finding.symbol);
  return {
    repoRoot,
    baseCommit,
    analyzedAt: new Date().toISOString(),
    findings: [candidate.finding],
    selectedFinding: candidate.finding,
    publicTestCoverage,
    source: 'sonarcloud',
    sonarScout: {
      hostUrl: fullReport.hostUrl,
      projectKey: fullReport.projectKey,
      branch: fullReport.branch,
      analyzedBranchSha: fullReport.analyzedBranchSha,
      fetchedAt: fullReport.fetchedAt,
      totalOpenIssues: fullReport.totalOpenIssues,
      replayableIssuesCount: fullReport.replayableIssuesCount,
      skippedIssuesCount: fullReport.skippedIssuesCount,
      skipReasonBreakdown: fullReport.skipReasonBreakdown,
      rankedIssues: fullReport.rankedIssues,
      rejected: fullReport.rejected,
      eligibleCandidates: fullReport.eligibleCandidates,
      selectedCandidate: candidate,
    },
  };
}

function extractCombinedFailureText(summary: PipelineRunSummary | null, err: unknown): string {
  const parts: string[] = [];
  if (err) {
    parts.push(err instanceof Error ? err.message : String(err));
  }
  if (summary?.repair?.attempts) {
    for (const att of summary.repair.attempts) {
      if (att.errorSummary) parts.push(att.errorSummary);
    }
  }
  if (summary?.replay && summary.replay.differentialVerdict !== 'fixed') {
    parts.push(`replay verdict: ${summary.replay.differentialVerdict}`);
  }
  return redactSecrets(parts.join(' | ')).trim();
}

function isNonRetryableTaskFailure(summary: PipelineRunSummary | null, combinedText: string): string | null {
  if (summary?.replay?.differentialVerdict === 'not_reproduced_on_base') {
    return 'not_reproduced_on_base';
  }
  if (summary?.replay?.differentialVerdict === 'integrity_failed') {
    return 'integrity_failed';
  }
  if (summary?.repair?.attempts.some((a) => a.status === 'policy_blocked')) {
    return 'policy_blocked';
  }
  if (combinedText.toLowerCase().includes('protected test violation')) {
    return 'policy_blocked';
  }
  return null;
}

interface ShiftRuntime {
  readonly config: ShiftConfig;
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly stopFilePath: string;
  readonly shiftLogPath: string;
  readonly ledger: NightwatchLedgerStore;
  readonly omega: OmegaCheckpointEngine;
  readonly lock: ReturnType<typeof acquireControllerLock>;
  readonly shiftAbort: AbortController;
  readonly now: () => number;
  readonly sleepFn: typeof interruptibleSleep;
  readonly pipelineRunner: (cfg: PipelineConfig) => Promise<PipelineRunSummary>;
  readonly maxAttemptsPerTurn: number;
  readonly maxTaskFailures: number;
  readonly taskTimeoutMs: number;
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;
  readonly heartbeatIntervalMs: number;
  readonly maxProviderCapRetries: number;
  readonly extras: ShiftExtras;
  shift: ShiftRunRecord;
  currentPhase: ShiftPhase;
  activeRunId: string | null;
  activeFindingId: string | null;
  stopRequested: boolean;
  stopReason: string | null;
  consecutiveProviderCaps: number;
  lastHeartbeat: ShiftHeartbeatRecord;
}

function computeCurrentPacing(rt: ShiftRuntime): SpendPacingEvaluation {
  const spend = rt.ledger.getTotalCommittedSpendSummary();
  return evaluateSpendPacing(
    {
      shiftBudgetCapUsd: rt.shift.budgetCapUsd,
      perSessionCapUsd: rt.shift.perSessionCapUsd,
      shiftStartedAtMs: Date.parse(rt.shift.startedAt),
      shiftDurationMs: rt.shift.durationMs,
      tailReserveMs: rt.config.tailReserveMs,
      minLaunchWindowMs: rt.config.minLaunchWindowMs,
    },
    spend.committedUsd,
    rt.now(),
  );
}

function emitHeartbeat(rt: ShiftRuntime, phase: ShiftPhase, detail: string | null): ShiftHeartbeatRecord {
  rt.currentPhase = phase;
  const pacing = computeCurrentPacing(rt);
  const hb: ShiftHeartbeatRecord = {
    shiftId: rt.shift.shiftId,
    pid: process.pid,
    status: rt.shift.status,
    phase,
    activeRunId: rt.activeRunId,
    activeFindingId: rt.activeFindingId,
    committedUsd: pacing.committedUsd,
    remainingUsd: pacing.remainingUsd,
    pacedAllowanceUsd: pacing.pacedAllowanceUsd,
    nextLaunchAt: pacing.nextLaunchAt,
    detail: detail ? redactSecrets(detail).slice(0, 400) : null,
    heartbeatAt: new Date(rt.now()).toISOString(),
  };
  rt.ledger.recordShiftHeartbeat(hb);
  rt.lastHeartbeat = hb;
  return hb;
}

function checkStopConditions(rt: ShiftRuntime): boolean {
  if (rt.stopRequested) return true;
  const fileReason = readStopFileReason(rt.stopFilePath);
  if (fileReason) {
    rt.stopRequested = true;
    rt.stopReason = fileReason;
    rt.shiftAbort.abort();
    appendShiftLog(rt.shiftLogPath, { event: 'stop_file_detected', reason: fileReason });
    rt.ledger.recordShiftEvent({
      shiftId: rt.shift.shiftId,
      eventType: 'stop_file_detected',
      detail: fileReason,
    });
    return true;
  }
  return false;
}

function persistShift(rt: ShiftRuntime, patch: Partial<ShiftRunRecord>): void {
  rt.shift = {
    ...rt.shift,
    ...patch,
    updatedAt: new Date(rt.now()).toISOString(),
  };
  rt.ledger.upsertShiftRun(rt.shift);
}

async function cleanupOrphanedWorkers(rt: ShiftRuntime): Promise<number> {
  const leases = rt.ledger.listUnreleasedWorkerLeases();
  let cleaned = 0;

  for (const lease of leases) {
    if (lease.pid !== process.pid && isProcessAlive(lease.pid)) {
      const res = await terminateProcessTree(lease.pid, {
        reason: 'shift-startup-orphan-cleanup',
      });
      if (res.terminated && res.method !== 'already-exited') {
        cleaned += 1;
      }
      appendShiftLog(rt.shiftLogPath, {
        event: 'orphan_worker_cleanup',
        pid: lease.pid,
        runId: lease.runId,
        method: res.method,
        terminated: res.terminated,
      });
      rt.ledger.recordShiftEvent({
        shiftId: rt.shift.shiftId,
        eventType: 'orphan_worker_cleanup',
        runId: lease.runId,
        detail: `Cleaned orphaned worker PID ${lease.pid} (${res.method})`,
      });
    }
    rt.ledger.releaseWorkerLeaseByPid(lease.pid);
  }
  return cleaned;
}

async function executePipelineWithTaskTimeout(
  rt: ShiftRuntime,
  pipelineCfg: PipelineConfig,
): Promise<{
  readonly summary: PipelineRunSummary | null;
  readonly error: unknown;
  readonly timedOut: boolean;
}> {
  const taskAbort = new AbortController();
  let timedOut = false;

  const onShiftAbort = () => taskAbort.abort();
  if (rt.shiftAbort.signal.aborted) {
    taskAbort.abort();
  } else {
    rt.shiftAbort.signal.addEventListener('abort', onShiftAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    taskAbort.abort();
  }, rt.taskTimeoutMs);

  const runId = pipelineCfg.runId ?? 'unknown';
  try {
    const summary = await rt.pipelineRunner({
      ...pipelineCfg,
      existingControllerLock: rt.lock,
      manageProcessSignals: false,
      abortSignal: taskAbort.signal,
      shiftBudgetCapUsd: rt.shift.budgetCapUsd,
      onProcessRegistered: (pid) => {
        rt.ledger.recordWorkerLease(pid, runId);
      },
      onProcessUnregistered: (pid) => {
        rt.ledger.releaseWorkerLeaseByPid(pid);
      },
    });
    return { summary, error: null, timedOut };
  } catch (err) {
    return { summary: null, error: err, timedOut };
  } finally {
    clearTimeout(timer);
    rt.shiftAbort.signal.removeEventListener('abort', onShiftAbort);
  }
}

function recordTaskFailureOrQuarantine(params: {
  readonly rt: ShiftRuntime;
  readonly finding: StaticFinding;
  readonly runId: string;
  readonly reason: string;
  readonly category: string;
  readonly nonRetryable: boolean;
}): TaskStateRecord {
  const { rt, finding, runId, reason, category, nonRetryable } = params;
  const nowIso = new Date(rt.now()).toISOString();
  const prev = rt.ledger.getTaskState(finding.fingerprint);
  const failureCount = (prev?.failureCount ?? 0) + 1;
  const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
  const shouldQuarantine = nonRetryable || failureCount >= rt.maxTaskFailures;

  const nextDelayMs = computeBackoffMs(failureCount, rt.backoffBaseMs, rt.backoffMaxMs);
  const nextEligibleAt = shouldQuarantine
    ? null
    : new Date(rt.now() + nextDelayMs).toISOString();

  const updated: TaskStateRecord = {
    findingKey: finding.fingerprint,
    findingId: finding.findingId,
    ruleId: finding.ruleId,
    file: finding.file,
    symbol: finding.symbol,
    status: shouldQuarantine ? 'quarantined' : 'backoff',
    failureCount,
    consecutiveFailures,
    lastError: redactSecrets(reason).slice(0, 600),
    lastFailureCategory: category,
    nextEligibleAt,
    quarantinedAt: shouldQuarantine ? nowIso : null,
    quarantineReason: shouldQuarantine ? redactSecrets(reason).slice(0, 400) : null,
    lastRunId: runId,
    prNumber: prev?.prNumber ?? null,
    prUrl: prev?.prUrl ?? null,
    branchName: prev?.branchName ?? `nightwatch/${runId}`,
    updatedAt: nowIso,
  };
  rt.ledger.upsertTaskState(updated);
  persistShift(rt, { tasksRejected: rt.shift.tasksRejected + 1 });

  const eventType = shouldQuarantine ? 'task_quarantined' : 'task_backoff';
  appendShiftLog(rt.shiftLogPath, {
    event: eventType,
    runId,
    findingId: finding.findingId,
    failureCount,
    category,
    nextEligibleAt,
    reason: updated.lastError,
  });
  rt.ledger.recordShiftEvent({
    shiftId: rt.shift.shiftId,
    eventType,
    runId,
    findingId: finding.findingId,
    detail: shouldQuarantine
      ? `Quarantined after ${failureCount} failure(s) (${category}): ${updated.quarantineReason}`
      : `Failure ${failureCount}/${rt.maxTaskFailures} (${category}); backing off ${Math.ceil(nextDelayMs / 1000)}s`,
  });
  return updated;
}

async function handleProviderOrGitHubLimit(params: {
  readonly rt: ShiftRuntime;
  readonly runId: string;
  readonly findingId: string;
  readonly combinedText: string;
}): Promise<'none' | 'waited' | 'stop_shift'> {
  const { rt, runId, findingId, combinedText } = params;

  const ghLimit = classifyGitHubRateLimitError(combinedText);
  if (ghLimit.isRateLimited) {
    appendShiftLog(rt.shiftLogPath, {
      event: 'github_rate_limit',
      runId,
      findingId,
      isSecondary: ghLimit.isSecondary,
      waitMs: ghLimit.suggestedWaitMs,
    });
    rt.ledger.recordShiftEvent({
      shiftId: rt.shift.shiftId,
      eventType: 'github_rate_limit',
      runId,
      findingId,
      detail: `GitHub rate limit (${ghLimit.isSecondary ? 'secondary' : 'primary'}); backing off ${Math.ceil(ghLimit.suggestedWaitMs / 1000)}s`,
    });
    emitHeartbeat(rt, 'rate_limit_wait', `GitHub rate-limit backoff (${Math.ceil(ghLimit.suggestedWaitMs / 1000)}s)`);
    await rt.sleepFn(ghLimit.suggestedWaitMs, {
      signal: rt.shiftAbort.signal,
      checkStop: () => checkStopConditions(rt),
      onTick: () => {
        emitHeartbeat(rt, 'rate_limit_wait', 'Waiting for GitHub rate-limit backoff');
      },
      tickIntervalMs: rt.heartbeatIntervalMs,
    });
    return 'waited';
  }

  const providerLimit = classifyProviderLimitError(combinedText);
  if (providerLimit.isProviderLimit) {
    rt.consecutiveProviderCaps += 1;
    const nowIso = new Date(rt.now()).toISOString();
    persistShift(rt, {
      providerCapCount: rt.shift.providerCapCount + 1,
      lastProviderCapReason: providerLimit.detail,
      lastProviderCapAt: nowIso,
    });
    appendShiftLog(rt.shiftLogPath, {
      event: 'provider_usage_cap',
      runId,
      findingId,
      kind: providerLimit.kind,
      retryable: providerLimit.retryable,
      consecutive: rt.consecutiveProviderCaps,
      detail: providerLimit.detail,
    });
    rt.ledger.recordShiftEvent({
      shiftId: rt.shift.shiftId,
      eventType: 'provider_usage_cap',
      runId,
      findingId,
      detail: `${providerLimit.kind}: ${providerLimit.detail}`,
    });

    const deadlineMs = Date.parse(rt.shift.deadlineAt);
    const waitMs = providerLimit.suggestedWaitMs ?? 60_000;
    const canRetryInWindow =
      providerLimit.retryable &&
      rt.consecutiveProviderCaps <= rt.maxProviderCapRetries &&
      rt.now() + waitMs < deadlineMs;

    if (!canRetryInWindow) {
      rt.stopRequested = true;
      rt.stopReason = `Provider ${providerLimit.kind}: ${providerLimit.detail}`;
      persistShift(rt, {
        status: 'stopped_provider_cap',
        stopReason: rt.stopReason,
      });
      return 'stop_shift';
    }

    emitHeartbeat(rt, 'rate_limit_wait', `Provider rate limit backoff (${Math.ceil(waitMs / 1000)}s)`);
    await rt.sleepFn(waitMs, {
      signal: rt.shiftAbort.signal,
      checkStop: () => checkStopConditions(rt),
      onTick: () => {
        emitHeartbeat(rt, 'rate_limit_wait', 'Waiting for provider rate-limit backoff');
      },
      tickIntervalMs: rt.heartbeatIntervalMs,
    });
    return 'waited';
  }

  return 'none';
}

function buildBasePipelineConfig(
  rt: ShiftRuntime,
  runId: string,
  maxAttempts: number,
  preselectedAnalysis?: AnalysisResult,
): PipelineConfig {
  const perTaskBudgetCap = Number(
    (rt.shift.perSessionCapUsd * Math.max(1, maxAttempts)).toFixed(6),
  );
  const isLocalPublish = rt.config.publishMode === 'local';
  const effectiveGithubRepo = isLocalPublish ? undefined : rt.config.githubPublishRepo;
  return {
    repoRoot: rt.repoRoot,
    stateDir: rt.stateDir,
    runId,
    maxBudgetUsd: Math.min(rt.shift.budgetCapUsd, perTaskBudgetCap),
    perAttemptReserveUsd: rt.shift.perSessionCapUsd,
    maxAttempts,
    maxModelRequests: rt.config.maxModelRequests ?? 12,
    attemptTimeoutSec: rt.config.attemptTimeoutSec ?? DEFAULT_ATTEMPT_TIMEOUT_SEC,
    tirionModel: rt.config.tirionModel ?? 'claude-haiku-4-5-20251001',
    tirionProviderProfile: rt.config.tirionProviderProfile ?? 'claude_code',
    repairDriver: rt.config.repairDriver ?? 'tirion',
    allowFixtureSmokeMode: rt.config.allowFixtureSmokeMode,
    laneBCandidateReruns: rt.config.flakyCandidateRuns ?? DEFAULT_FLAKY_CANDIDATE_RERUNS,
    findingSource: rt.config.findingSource ?? 'sonarcloud',
    publishMode: rt.config.publishMode,
    sonarHostUrl: rt.config.sonarHostUrl ?? 'https://sonarcloud.io',
    sonarProjectKey: rt.config.sonarProjectKey ?? 'solnikhil_umami',
    sonarBranch: rt.config.sonarBranch ?? 'master',
    sonarToken: rt.config.sonarToken,
    githubPublishRepo: effectiveGithubRepo,
    githubBaseBranch: rt.config.githubBaseBranch ?? 'master',
    sonarPollAttempts: rt.config.sonarPollAttempts ?? 8,
    sonarPollIntervalMs: rt.config.sonarPollIntervalMs ?? 12_000,
    sonarInitialDelayMs:
      rt.config.sonarInitialDelayMs ?? (effectiveGithubRepo ? 15_000 : 0),
    preferredSonarRule: rt.config.preferredSonarRule,
    preferredTargetFile: rt.config.preferredTargetFile,
    fetchImpl: rt.config.fetchImpl,
    preselectedAnalysis,
  };
}

function recordResumedSuccess(params: {
  readonly rt: ShiftRuntime;
  readonly runId: string;
  readonly summary: PipelineRunSummary;
  readonly fallbackFinding: StaticFinding | undefined;
  readonly openPrs: OpenGitHubPrInfo[];
}): void {
  const { rt, runId, summary, fallbackFinding, openPrs } = params;
  const resolvedFinding = summary.analysis?.selectedFinding ?? fallbackFinding;
  if (resolvedFinding) {
    rt.ledger.upsertTaskState({
      findingKey: resolvedFinding.fingerprint,
      findingId: resolvedFinding.findingId,
      ruleId: resolvedFinding.ruleId,
      file: resolvedFinding.file,
      symbol: resolvedFinding.symbol,
      status: 'completed',
      failureCount: rt.ledger.getTaskState(resolvedFinding.fingerprint)?.failureCount ?? 0,
      consecutiveFailures: 0,
      lastError: null,
      lastFailureCategory: null,
      nextEligibleAt: null,
      quarantinedAt: null,
      quarantineReason: null,
      lastRunId: runId,
      prNumber: summary.prCandidate?.prNumber ?? null,
      prUrl: summary.prCandidate?.prUrl ?? null,
      branchName: summary.prCandidate?.branchName ?? `nightwatch/${runId}`,
      updatedAt: new Date(rt.now()).toISOString(),
    });
  }
  persistShift(rt, { tasksVerified: rt.shift.tasksVerified + 1 });
  const pr = summary.prCandidate;
  if (pr?.prNumber && pr.prUrl && !openPrs.some((p) => p.number === pr.prNumber)) {
    openPrs.push({
      number: pr.prNumber,
      url: pr.prUrl,
      headRefName: pr.branchName,
      headRefOid: pr.headCommit,
      isDraft: pr.prState === 'draft',
      state: 'OPEN',
      title: pr.title,
      body: pr.bodyMarkdown,
    });
  }
  appendShiftLog(rt.shiftLogPath, {
    event: 'omega_run_resume_succeeded',
    runId,
    resumedFromStage: summary.resumedFromStage,
    prNumber: pr?.prNumber ?? null,
    prUrl: pr?.prUrl ?? null,
  });
}

async function waitPacingBeforeResume(rt: ShiftRuntime, runId: string): Promise<boolean> {
  const pacing = computeCurrentPacing(rt);
  if (pacing.decision === 'budget_exhausted') {
    persistShift(rt, { status: 'stopped_budget_exhausted', stopReason: pacing.reason });
    rt.stopRequested = true;
    rt.stopReason = pacing.reason;
    return false;
  }
  if (pacing.decision !== 'wait_for_pacing') {
    return true;
  }
  emitHeartbeat(rt, 'pacing_wait', `Pacing wait before resuming ${runId}`);
  const waitStart = rt.now();
  await rt.sleepFn(pacing.waitMs, {
    signal: rt.shiftAbort.signal,
    checkStop: () => checkStopConditions(rt),
    onTick: () => {
      emitHeartbeat(rt, 'pacing_wait', `Waiting for pacing slot before resuming ${runId}`);
    },
    tickIntervalMs: rt.heartbeatIntervalMs,
  });
  persistShift(rt, {
    pacingWaitsCount: rt.shift.pacingWaitsCount + 1,
    totalPacingWaitMs: rt.shift.totalPacingWaitMs + Math.max(0, rt.now() - waitStart),
  });
  return !checkStopConditions(rt);
}

async function resumeIncompleteOmegaRuns(
  rt: ShiftRuntime,
  openPrs: OpenGitHubPrInfo[],
): Promise<number> {
  const allRuns = await rt.omega.listRuns();
  const incomplete = allRuns.filter((r) => r.status === 'running' || r.status === 'queued');
  let resumedCount = 0;

  for (const rec of incomplete) {
    if (checkStopConditions(rt)) break;
    const state = rt.omega.extractState(rec);
    const runId = state.nightwatchRunId;
    const analyzedPayload = state.stagePayloads.analyzed as unknown as AnalysisResult | undefined;
    const finding = analyzedPayload?.selectedFinding;
    const repairDone = state.completedStages.includes('repaired');

    if (!repairDone && !(await waitPacingBeforeResume(rt, runId))) {
      break;
    }

    rt.activeRunId = runId;
    rt.activeFindingId = finding?.findingId ?? null;
    emitHeartbeat(
      rt,
      'recovering',
      `Resuming interrupted Omega run ${runId} from stage ${state.lastCompletedStage ?? 'start'}`,
    );
    appendShiftLog(rt.shiftLogPath, {
      event: 'omega_run_resume_start',
      runId,
      omegaRunId: rec.id,
      lastCompletedStage: state.lastCompletedStage,
      repairDone,
    });
    rt.ledger.recordShiftEvent({
      shiftId: rt.shift.shiftId,
      eventType: 'omega_run_resume_start',
      runId,
      findingId: finding?.findingId ?? null,
      detail: `Resuming interrupted Omega run ${runId} (lastCompletedStage=${state.lastCompletedStage ?? 'none'}, repairDone=${repairDone})`,
    });

    const prevLaunches = rt.ledger.getSpendSummary(runId).attemptsUsed;
    const maxAttempts = repairDone
      ? Math.max(1, prevLaunches)
      : Math.max(rt.maxAttemptsPerTurn, prevLaunches + rt.maxAttemptsPerTurn);

    const execRes = await executePipelineWithTaskTimeout(
      rt,
      buildBasePipelineConfig(rt, runId, maxAttempts, analyzedPayload),
    );
    resumedCount += 1;
    rt.activeRunId = null;
    rt.activeFindingId = null;

    if (execRes.summary?.status === 'succeeded') {
      recordResumedSuccess({
        rt,
        runId,
        summary: execRes.summary,
        fallbackFinding: finding,
        openPrs,
      });
      continue;
    }
    if (execRes.error instanceof BudgetExceededError) {
      persistShift(rt, { status: 'stopped_budget_exhausted', stopReason: execRes.error.message });
      rt.stopRequested = true;
      rt.stopReason = execRes.error.message;
      break;
    }
    if (rt.stopRequested) break;

    const combinedText = extractCombinedFailureText(execRes.summary, execRes.error);
    const limitAction = await handleProviderOrGitHubLimit({
      rt,
      runId,
      findingId: finding?.findingId ?? runId,
      combinedText,
    });
    if (limitAction === 'stop_shift') break;
    if (limitAction === 'none' && finding) {
      const nonRetry = isNonRetryableTaskFailure(execRes.summary, combinedText);
      recordTaskFailureOrQuarantine({
        rt,
        finding,
        runId,
        reason: execRes.timedOut
          ? `Task timed out after ${Math.round(rt.taskTimeoutMs / 1000)}s during resume.`
          : combinedText || 'Resumed run failed.',
        category: execRes.timedOut ? 'task_timeout' : (nonRetry ?? 'resume_failed'),
        nonRetryable: nonRetry !== null,
      });
    }
  }

  return resumedCount;
}

async function loadScoutCandidates(rt: ShiftRuntime): Promise<{
  readonly fullReport: SonarFullRankingReport | null;
  readonly candidates: readonly SonarScoutCandidate[];
  readonly laneACandidates: readonly SonarScoutCandidate[];
  readonly localAnalysis: AnalysisResult | null;
}> {
  emitHeartbeat(rt, 'scouting', 'Loading ranked candidate backlog');

  if (rt.config.findingSource === 'local_static') {
    const local = analyzeUmamiRepository(rt.repoRoot);
    return { fullReport: null, candidates: [], laneACandidates: [], localAnalysis: local };
  }

  const hostUrl = (rt.config.sonarHostUrl ?? 'https://sonarcloud.io').replace(/\/$/, '');
  const projectKey = rt.config.sonarProjectKey ?? 'solnikhil_umami';

  let fullReport: SonarFullRankingReport;
  if (rt.config.scoutLoader) {
    fullReport = await rt.config.scoutLoader({
      repoRoot: rt.repoRoot,
      hostUrl,
      projectKey,
      branch: rt.config.sonarBranch,
      token: rt.config.sonarToken,
      signal: rt.shiftAbort.signal,
    });
  } else if (rt.config.scoutRankingPath && fs.existsSync(path.resolve(rt.config.scoutRankingPath))) {
    fullReport = JSON.parse(
      fs.readFileSync(path.resolve(rt.config.scoutRankingPath), 'utf8'),
    ) as SonarFullRankingReport;
  } else {
    const fetched = await fetchSonarOpenIssues({
      hostUrl,
      projectKey,
      branch: rt.config.sonarBranch,
      token: rt.config.sonarToken,
      fetchImpl: rt.config.fetchImpl,
      signal: rt.shiftAbort.signal,
      onRateLimitWait: async (waitMs, reason) => {
        emitHeartbeat(rt, 'rate_limit_wait', reason);
        appendShiftLog(rt.shiftLogPath, { event: 'sonar_rate_limit_wait', waitMs, reason });
      },
    });
    fullReport = rankAllSonarIssues({
      repoRoot: rt.repoRoot,
      hostUrl,
      projectKey,
      branch: fetched.branch,
      analyzedBranchSha: fetched.analyzedBranchSha,
      rawIssues: fetched.issues,
      preferredRule: rt.config.preferredSonarRule,
      preferredFile: rt.config.preferredTargetFile,
    });
  }

  // Persist scout ranking inside stateDir so Morning Report always shows full triage breakdown
  const savedScoutPath = path.join(rt.stateDir, 'scout-ranking.json');
  fs.writeFileSync(savedScoutPath, `${JSON.stringify(fullReport, null, 2)}\n`, 'utf8');

  return {
    fullReport,
    candidates: fullReport.eligibleCandidates,
    laneACandidates: fullReport.laneACandidates ?? [],
    localAnalysis: null,
  };
}

function fetchOpenPrsSafely(rt: ShiftRuntime): OpenGitHubPrInfo[] {
  if (rt.config.publishMode === 'local' || !rt.config.githubPublishRepo) return [];
  try {
    if (rt.config.openPrsLoader) {
      return [...rt.config.openPrsLoader(rt.config.githubPublishRepo)];
    }
    return listOpenGitHubPrs({
      repoFullName: rt.config.githubPublishRepo,
      cwd: rt.repoRoot,
    });
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    appendShiftLog(rt.shiftLogPath, { event: 'github_open_prs_fetch_warning', error: msg });
    return [];
  }
}

function selectNextCandidate(params: {
  readonly rt: ShiftRuntime;
  readonly candidates: readonly SonarScoutCandidate[];
  readonly openPrs: readonly OpenGitHubPrInfo[];
  readonly completedFindings: ReadonlySet<string>;
}): {
  readonly candidate: SonarScoutCandidate | null;
  readonly earliestBackoffMs: number | null;
} {
  const { rt, candidates, openPrs, completedFindings } = params;
  const nowMs = rt.now();
  let earliestBackoffMs: number | null = null;

  for (const candidate of candidates) {
    const f = candidate.finding;
    if (completedFindings.has(f.fingerprint) || completedFindings.has(f.findingId)) {
      continue;
    }

    const existingState = rt.ledger.getTaskState(f.fingerprint);
    if (existingState) {
      if (
        existingState.status === 'completed' ||
        existingState.status === 'reused_existing_pr' ||
        existingState.status === 'quarantined' ||
        existingState.status === 'skipped'
      ) {
        continue;
      }
      if (existingState.status === 'backoff' && existingState.nextEligibleAt) {
        const eligibleMs = Date.parse(existingState.nextEligibleAt);
        if (Number.isFinite(eligibleMs) && eligibleMs > nowMs) {
          earliestBackoffMs =
            earliestBackoffMs === null ? eligibleMs : Math.min(earliestBackoffMs, eligibleMs);
          continue;
        }
      }
    }

    const taskId = deriveDeterministicTaskId(f);
    const expectedBranch = `nightwatch/${taskId}`;
    const existingPr = findMatchingOpenPrForFinding({
      openPrs,
      expectedBranchName: expectedBranch,
      findingId: f.findingId,
      ruleId: f.ruleId,
      file: f.file,
      symbol: f.symbol,
      sonarIssueKey: f.sonarIssueKey,
    });

    if (existingPr) {
      const nowIso = new Date(nowMs).toISOString();
      rt.ledger.upsertTaskState({
        findingKey: f.fingerprint,
        findingId: f.findingId,
        ruleId: f.ruleId,
        file: f.file,
        symbol: f.symbol,
        status: 'reused_existing_pr',
        failureCount: existingState?.failureCount ?? 0,
        consecutiveFailures: 0,
        lastError: null,
        lastFailureCategory: null,
        nextEligibleAt: null,
        quarantinedAt: null,
        quarantineReason: null,
        lastRunId: existingState?.lastRunId ?? taskId,
        prNumber: existingPr.pr.number,
        prUrl: existingPr.pr.url,
        branchName: existingPr.pr.headRefName,
        updatedAt: nowIso,
      });
      persistShift(rt, { tasksReusedPr: rt.shift.tasksReusedPr + 1 });
      appendShiftLog(rt.shiftLogPath, {
        event: 'pr_reused_existing',
        findingId: f.findingId,
        matchKind: existingPr.matchKind,
        isExternalBranch: existingPr.isExternalBranch,
        prNumber: existingPr.pr.number,
        prUrl: existingPr.pr.url,
        branchName: existingPr.pr.headRefName,
      });
      rt.ledger.recordShiftEvent({
        shiftId: rt.shift.shiftId,
        eventType: 'pr_reused_existing',
        findingId: f.findingId,
        detail: `Reused existing open PR #${existingPr.pr.number} (${existingPr.pr.headRefName}, match=${existingPr.matchKind}) without modifying or duplicating it.`,
      });
      continue;
    }

    return { candidate, earliestBackoffMs };
  }

  return { candidate: null, earliestBackoffMs };
}

async function runSingleCandidateTask(params: {
  readonly rt: ShiftRuntime;
  readonly candidate: SonarScoutCandidate | null;
  readonly analysis: AnalysisResult;
  readonly openPrs: OpenGitHubPrInfo[];
  readonly completedFindings: Set<string>;
}): Promise<'continue' | 'stop_shift'> {
  const { rt, analysis, openPrs, completedFindings } = params;
  const finding = analysis.selectedFinding;
  const runId = deriveDeterministicTaskId(finding);
  const existingState = rt.ledger.getTaskState(finding.fingerprint);
  const prevLaunches = rt.ledger.getSpendSummary(runId).attemptsUsed;
  const maxAttempts = prevLaunches + rt.maxAttemptsPerTurn;

  rt.activeRunId = runId;
  rt.activeFindingId = finding.findingId;
  rt.ledger.upsertTaskState({
    findingKey: finding.fingerprint,
    findingId: finding.findingId,
    ruleId: finding.ruleId,
    file: finding.file,
    symbol: finding.symbol,
    status: 'in_progress',
    failureCount: existingState?.failureCount ?? 0,
    consecutiveFailures: existingState?.consecutiveFailures ?? 0,
    lastError: existingState?.lastError ?? null,
    lastFailureCategory: existingState?.lastFailureCategory ?? null,
    nextEligibleAt: null,
    quarantinedAt: null,
    quarantineReason: null,
    lastRunId: runId,
    prNumber: existingState?.prNumber ?? null,
    prUrl: existingState?.prUrl ?? null,
    branchName: `nightwatch/${runId}`,
    updatedAt: new Date(rt.now()).toISOString(),
  });
  persistShift(rt, { tasksAttempted: rt.shift.tasksAttempted + 1 });
  emitHeartbeat(rt, 'running_task', `Running ${runId} (${finding.ruleId} in ${finding.file}#${finding.symbol})`);
  appendShiftLog(rt.shiftLogPath, {
    event: 'task_started',
    runId,
    findingId: finding.findingId,
    ruleId: finding.ruleId,
    file: finding.file,
    symbol: finding.symbol,
    maxAttempts,
  });

  const execRes = await executePipelineWithTaskTimeout(
    rt,
    buildBasePipelineConfig(rt, runId, maxAttempts, analysis),
  );
  rt.activeRunId = null;
  rt.activeFindingId = null;

  if (execRes.summary?.status === 'succeeded') {
    rt.consecutiveProviderCaps = 0;
    completedFindings.add(finding.fingerprint);
    completedFindings.add(finding.findingId);
    const pr = execRes.summary.prCandidate;
    rt.ledger.upsertTaskState({
      findingKey: finding.fingerprint,
      findingId: finding.findingId,
      ruleId: finding.ruleId,
      file: finding.file,
      symbol: finding.symbol,
      status: 'completed',
      failureCount: existingState?.failureCount ?? 0,
      consecutiveFailures: 0,
      lastError: null,
      lastFailureCategory: null,
      nextEligibleAt: null,
      quarantinedAt: null,
      quarantineReason: null,
      lastRunId: runId,
      prNumber: pr?.prNumber ?? null,
      prUrl: pr?.prUrl ?? null,
      branchName: pr?.branchName ?? `nightwatch/${runId}`,
      updatedAt: new Date(rt.now()).toISOString(),
    });
    persistShift(rt, { tasksVerified: rt.shift.tasksVerified + 1 });
    if (pr?.prNumber && pr.prUrl && !openPrs.some((p) => p.number === pr.prNumber)) {
      openPrs.push({
        number: pr.prNumber,
        url: pr.prUrl,
        headRefName: pr.branchName,
        headRefOid: pr.headCommit,
        isDraft: pr.prState === 'draft',
        state: 'OPEN',
        title: pr.title,
        body: pr.bodyMarkdown,
      });
    }
    appendShiftLog(rt.shiftLogPath, {
      event: 'task_succeeded',
      runId,
      findingId: finding.findingId,
      headCommit: execRes.summary.repair?.headCommit ?? null,
      sonarStatus: execRes.summary.sonar?.status ?? null,
      prNumber: pr?.prNumber ?? null,
      prUrl: pr?.prUrl ?? null,
    });
    rt.ledger.recordShiftEvent({
      shiftId: rt.shift.shiftId,
      eventType: 'task_succeeded',
      runId,
      findingId: finding.findingId,
      detail: `Verified fix (${execRes.summary.repair?.headCommit?.slice(0, 12) ?? 'n/a'}), Sonar=${execRes.summary.sonar?.status ?? 'n/a'}, PR=${pr?.prUrl ?? 'local_staged'}`,
    });
    return 'continue';
  }

  if (execRes.error instanceof BudgetExceededError) {
    const spend = rt.ledger.getTotalCommittedSpendSummary();
    const remaining = rt.shift.budgetCapUsd - spend.committedUsd;
    if (remaining < rt.shift.perSessionCapUsd - 1e-9) {
      persistShift(rt, { status: 'stopped_budget_exhausted', stopReason: execRes.error.message });
      rt.stopRequested = true;
      rt.stopReason = execRes.error.message;
      return 'stop_shift';
    }
    recordTaskFailureOrQuarantine({
      rt,
      finding,
      runId,
      reason: execRes.error.message,
      category: 'task_budget_exceeded',
      nonRetryable: true,
    });
    return 'continue';
  }

  if (rt.stopRequested) {
    // Graceful stop interrupted the task — leave pending so next shift can resume cleanly
    rt.ledger.upsertTaskState({
      findingKey: finding.fingerprint,
      findingId: finding.findingId,
      ruleId: finding.ruleId,
      file: finding.file,
      symbol: finding.symbol,
      status: 'pending',
      failureCount: existingState?.failureCount ?? 0,
      consecutiveFailures: existingState?.consecutiveFailures ?? 0,
      lastError: existingState?.lastError ?? null,
      lastFailureCategory: existingState?.lastFailureCategory ?? null,
      nextEligibleAt: null,
      quarantinedAt: null,
      quarantineReason: null,
      lastRunId: runId,
      prNumber: existingState?.prNumber ?? null,
      prUrl: existingState?.prUrl ?? null,
      branchName: `nightwatch/${runId}`,
      updatedAt: new Date(rt.now()).toISOString(),
    });
    return 'stop_shift';
  }

  const combinedText = extractCombinedFailureText(execRes.summary, execRes.error);
  const limitOutcome = await handleProviderOrGitHubLimit({
    rt,
    runId,
    findingId: finding.findingId,
    combinedText,
  });
  if (limitOutcome === 'stop_shift') {
    rt.ledger.upsertTaskState({
      findingKey: finding.fingerprint,
      findingId: finding.findingId,
      ruleId: finding.ruleId,
      file: finding.file,
      symbol: finding.symbol,
      status: 'pending',
      failureCount: existingState?.failureCount ?? 0,
      consecutiveFailures: existingState?.consecutiveFailures ?? 0,
      lastError: redactSecrets(combinedText).slice(0, 400),
      lastFailureCategory: 'provider_usage_cap',
      nextEligibleAt: null,
      quarantinedAt: null,
      quarantineReason: null,
      lastRunId: runId,
      prNumber: existingState?.prNumber ?? null,
      prUrl: existingState?.prUrl ?? null,
      branchName: `nightwatch/${runId}`,
      updatedAt: new Date(rt.now()).toISOString(),
    });
    return 'stop_shift';
  }
  if (limitOutcome === 'waited') {
    rt.ledger.upsertTaskState({
      findingKey: finding.fingerprint,
      findingId: finding.findingId,
      ruleId: finding.ruleId,
      file: finding.file,
      symbol: finding.symbol,
      status: 'pending',
      failureCount: existingState?.failureCount ?? 0,
      consecutiveFailures: existingState?.consecutiveFailures ?? 0,
      lastError: redactSecrets(combinedText).slice(0, 400),
      lastFailureCategory: 'rate_limit',
      nextEligibleAt: null,
      quarantinedAt: null,
      quarantineReason: null,
      lastRunId: runId,
      prNumber: existingState?.prNumber ?? null,
      prUrl: existingState?.prUrl ?? null,
      branchName: `nightwatch/${runId}`,
      updatedAt: new Date(rt.now()).toISOString(),
    });
    return 'continue';
  }

  const nonRetryCategory = isNonRetryableTaskFailure(execRes.summary, combinedText);
  recordTaskFailureOrQuarantine({
    rt,
    finding,
    runId,
    reason: execRes.timedOut
      ? `Task timed out after ${Math.round(rt.taskTimeoutMs / 1000)}s.`
      : combinedText || 'Task failed without diagnostic output.',
    category: execRes.timedOut ? 'task_timeout' : (nonRetryCategory ?? 'repair_failed'),
    nonRetryable: nonRetryCategory !== null,
  });
  return 'continue';
}

function resolveEnabledLanes(config: ShiftConfig): WorkLane[] {
  if (config.lanes && config.lanes.length > 0) {
    return Array.from(new Set(config.lanes));
  }
  return ['sonar_public_test', 'lane_a_additive_test', 'lane_b_flaky_test'];
}

function resolveAvailableFlakySuites(repoRoot: string, config: ShiftConfig): string[] {
  const requested = config.flakySuites ?? DEFAULT_UMAMI_FLAKY_CANDIDATE_SUITES;
  return requested
    .map((s) => s.replaceAll('\\', '/'))
    .filter((rel) => fs.existsSync(path.join(repoRoot, rel)));
}

function pickNextFlakySuite(params: {
  readonly rt: ShiftRuntime;
  readonly suites: readonly string[];
  readonly baseCommit: string;
  readonly completedFindings: ReadonlySet<string>;
}): string | null {
  for (const suite of params.suites) {
    const fp = `lane_b_flaky::${suite}::${params.baseCommit.slice(0, 12)}`;
    if (params.completedFindings.has(fp)) continue;
    const st = params.rt.ledger.getTaskState(fp);
    if (
      st &&
      (st.status === 'completed' ||
        st.status === 'quarantined' ||
        st.status === 'reused_existing_pr' ||
        st.status === 'skipped')
    ) {
      continue;
    }
    return suite;
  }
  return null;
}

async function runLaneBSuiteTask(params: {
  readonly rt: ShiftRuntime;
  readonly suiteFile: string;
  readonly baseCommit: string;
  readonly openPrs: OpenGitHubPrInfo[];
  readonly completedFindings: Set<string>;
}): Promise<{ readonly status: 'continue' | 'stop_shift'; readonly spentRepairSlot: boolean }> {
  const { rt, suiteFile, baseCommit, openPrs, completedFindings } = params;
  const detectFn = rt.config.flakyDetector ?? detectFlakySuite;
  const diagnoseFn = rt.config.flakyDiagnoser ?? diagnoseFlakySuite;
  const registry = new ProcessTreeRegistry();

  emitHeartbeat(rt, 'running_task', `Lane B scanning flaky suite ${suiteFile}`);
  // Detection reruns and diagnosis are flaky-rerun time, not repair time.
  const { detection, diagnosis } = await rt.extras.track('flaky', () =>
    rt.extras.beating(`Lane B scanning flaky suite ${suiteFile}`, async () => {
      const det = await detectFn({
        repoRoot: rt.repoRoot,
        baseCommit,
        suiteFile,
        runs: rt.config.flakyRuns ?? DEFAULT_FLAKY_DETECTION_RUNS,
        tzVariants: rt.config.flakyTzVariants,
        processRegistry: registry,
      });
      const diag = await diagnoseFn({
        repoRoot: rt.repoRoot,
        detection: det,
        processRegistry: registry,
      });
      return { detection: det, diagnosis: diag };
    }),
  );

  const finding = buildFlakyTestFinding(detection, diagnosis);
  appendShiftLog(rt.shiftLogPath, {
    event: 'lane_b_suite_diagnosed',
    suiteFile,
    runs: detection.runs,
    failedRuns: detection.failedRuns,
    classification: detection.classification,
    rootCauseLocation: diagnosis.rootCauseLocation,
    repairEligible: diagnosis.repairEligible,
    recommendedAction: diagnosis.recommendedAction,
  });
  rt.ledger.recordShiftEvent({
    shiftId: rt.shift.shiftId,
    eventType: 'lane_b_suite_diagnosed',
    findingId: finding.findingId,
    detail: `Lane B ${suiteFile}: ${detection.failedRuns}/${detection.runs} failed (${detection.classification}), rootCause=${diagnosis.rootCauseLocation}, action=${diagnosis.recommendedAction}`,
  });

  if (diagnosis.recommendedAction === 'no_action') {
    const diagRecord: FlakyDiagnosisRecord = {
      diagnosisId: `diag_${crypto.randomBytes(6).toString('hex')}`,
      runId: deriveDeterministicTaskId(finding),
      suiteFile,
      baseCommit,
      classification: detection.classification,
      rootCauseLocation: diagnosis.rootCauseLocation,
      repairEligible: false,
      diagnosisOnly: true,
      evidenceKind: 'rerun_statistics',
      rerunStatistics: buildRerunStatisticsEvidence({
        detection,
        diagnosis,
        candidateRuns: 0,
        candidateFailures: 0,
        diagnosisOnly: true,
      }),
      diagnosisMarkdownPath: null,
      createdAt: new Date(rt.now()).toISOString(),
    };
    rt.ledger.saveFlakyDiagnosis(diagRecord);
    completedFindings.add(finding.fingerprint);
    rt.ledger.upsertTaskState({
      findingKey: finding.fingerprint,
      findingId: finding.findingId,
      ruleId: finding.ruleId,
      file: finding.file,
      symbol: finding.symbol,
      status: 'completed',
      failureCount: 0,
      consecutiveFailures: 0,
      lastError: null,
      lastFailureCategory: null,
      nextEligibleAt: null,
      quarantinedAt: null,
      quarantineReason: null,
      lastRunId: diagRecord.runId,
      prNumber: null,
      prUrl: null,
      branchName: null,
      updatedAt: new Date(rt.now()).toISOString(),
    });
    return { status: 'continue', spentRepairSlot: false };
  }

  const analysis: AnalysisResult = {
    repoRoot: rt.repoRoot,
    baseCommit,
    analyzedAt: new Date(rt.now()).toISOString(),
    findings: [finding],
    selectedFinding: finding,
    publicTestCoverage: [],
    source: 'local_static',
  };

  if (diagnosis.repairEligible) {
    const pacing = computeCurrentPacing(rt);
    if (pacing.decision === 'wait_for_pacing') {
      const ok = await rt.extras.track('idle', () => waitForPacingSlot(rt, pacing));
      if (!ok) return { status: 'stop_shift', spentRepairSlot: false };
    } else if (pacing.decision === 'budget_exhausted') {
      rt.stopReason = pacing.reason;
      persistShift(rt, { status: 'stopped_budget_exhausted', stopReason: pacing.reason });
      return { status: 'stop_shift', spentRepairSlot: false };
    }
  }

  // Only the Tirion repair session and its verification count as repair time.
  const outcome = await rt.extras.track('repair', () =>
    runSingleCandidateTask({
      rt,
      candidate: null,
      analysis,
      openPrs,
      completedFindings,
    }),
  );
  return { status: outcome, spentRepairSlot: diagnosis.repairEligible };
}

function pickNextWorkItemForLane(params: {
  readonly lane: WorkLane;
  readonly rt: ShiftRuntime;
  readonly scout: {
    readonly fullReport: SonarFullRankingReport | null;
    readonly candidates: readonly SonarScoutCandidate[];
    readonly laneACandidates: readonly SonarScoutCandidate[];
    readonly localAnalysis: AnalysisResult | null;
  };
  readonly baseCommit: string;
  readonly openPrs: readonly OpenGitHubPrInfo[];
  readonly completedFindings: ReadonlySet<string>;
  readonly flakySuites: readonly string[];
}): {
  readonly kind: 'pipeline' | 'lane_b_suite' | 'none';
  readonly nextAnalysis: AnalysisResult | null;
  readonly nextCandidate: SonarScoutCandidate | null;
  readonly flakySuite: string | null;
  readonly earliestBackoffMs: number | null;
} {
  const { lane, rt, scout, baseCommit, openPrs, completedFindings, flakySuites } = params;

  if (lane === 'lane_b_flaky_test') {
    const suite = pickNextFlakySuite({ rt, suites: flakySuites, baseCommit, completedFindings });
    return {
      kind: suite ? 'lane_b_suite' : 'none',
      nextAnalysis: null,
      nextCandidate: null,
      flakySuite: suite,
      earliestBackoffMs: null,
    };
  }

  if (lane === 'sonar_public_test' && scout.localAnalysis) {
    const f = scout.localAnalysis.selectedFinding;
    const st = rt.ledger.getTaskState(f.fingerprint);
    const done =
      completedFindings.has(f.fingerprint) ||
      st?.status === 'completed' ||
      st?.status === 'quarantined' ||
      st?.status === 'reused_existing_pr';
    if (done) {
      return { kind: 'none', nextAnalysis: null, nextCandidate: null, flakySuite: null, earliestBackoffMs: null };
    }
    if (st?.status === 'backoff' && st.nextEligibleAt && Date.parse(st.nextEligibleAt) > rt.now()) {
      return {
        kind: 'none',
        nextAnalysis: null,
        nextCandidate: null,
        flakySuite: null,
        earliestBackoffMs: Date.parse(st.nextEligibleAt),
      };
    }
    return {
      kind: 'pipeline',
      nextAnalysis: scout.localAnalysis,
      nextCandidate: null,
      flakySuite: null,
      earliestBackoffMs: null,
    };
  }

  if (!scout.fullReport) {
    return { kind: 'none', nextAnalysis: null, nextCandidate: null, flakySuite: null, earliestBackoffMs: null };
  }

  const list = lane === 'lane_a_additive_test' ? scout.laneACandidates : scout.candidates;
  const picked = selectNextCandidate({
    rt,
    candidates: list,
    openPrs,
    completedFindings,
  });
  const nextAnalysis = picked.candidate
    ? buildAnalysisForCandidate({
        repoRoot: rt.repoRoot,
        baseCommit,
        fullReport: scout.fullReport,
        candidate: picked.candidate,
      })
    : null;
  return {
    kind: nextAnalysis ? 'pipeline' : 'none',
    nextAnalysis,
    nextCandidate: picked.candidate,
    flakySuite: null,
    earliestBackoffMs: picked.earliestBackoffMs,
  };
}

function pickNextWorkItem(params: {
  readonly rt: ShiftRuntime;
  readonly scout: {
    readonly fullReport: SonarFullRankingReport | null;
    readonly candidates: readonly SonarScoutCandidate[];
    readonly laneACandidates: readonly SonarScoutCandidate[];
    readonly localAnalysis: AnalysisResult | null;
  };
  readonly baseCommit: string;
  readonly openPrs: readonly OpenGitHubPrInfo[];
  readonly completedFindings: ReadonlySet<string>;
  readonly enabledLanes: readonly WorkLane[];
  readonly laneCursor: number;
  readonly flakySuites: readonly string[];
}): {
  readonly kind: 'pipeline' | 'lane_b_suite' | 'none';
  readonly selectedLane: WorkLane | null;
  readonly nextLaneCursor: number;
  readonly nextAnalysis: AnalysisResult | null;
  readonly nextCandidate: SonarScoutCandidate | null;
  readonly flakySuite: string | null;
  readonly earliestBackoffMs: number | null;
} {
  const { enabledLanes, laneCursor } = params;
  const interleaved = (params.rt.config.laneSchedule ?? 'interleaved') === 'interleaved';
  let earliestBackoffMs: number | null = null;

  for (let offset = 0; offset < enabledLanes.length; offset++) {
    const idx = interleaved ? (laneCursor + offset) % enabledLanes.length : offset;
    const lane = enabledLanes[idx]!;
    const picked = pickNextWorkItemForLane({
      lane,
      rt: params.rt,
      scout: params.scout,
      baseCommit: params.baseCommit,
      openPrs: params.openPrs,
      completedFindings: params.completedFindings,
      flakySuites: params.flakySuites,
    });
    if (picked.earliestBackoffMs !== null) {
      earliestBackoffMs =
        earliestBackoffMs === null
          ? picked.earliestBackoffMs
          : Math.min(earliestBackoffMs, picked.earliestBackoffMs);
    }
    if (picked.kind !== 'none') {
      return {
        kind: picked.kind,
        selectedLane: lane,
        nextLaneCursor: (idx + 1) % enabledLanes.length,
        nextAnalysis: picked.nextAnalysis,
        nextCandidate: picked.nextCandidate,
        flakySuite: picked.flakySuite,
        earliestBackoffMs,
      };
    }
  }

  return {
    kind: 'none',
    selectedLane: null,
    nextLaneCursor: laneCursor,
    nextAnalysis: null,
    nextCandidate: null,
    flakySuite: null,
    earliestBackoffMs,
  };
}

async function waitForPacingSlot(rt: ShiftRuntime, pacing: SpendPacingEvaluation): Promise<boolean> {
  const waitStart = rt.now();
  emitHeartbeat(rt, 'pacing_wait', pacing.reason);
  appendShiftLog(rt.shiftLogPath, {
    event: 'pacing_wait',
    waitMs: pacing.waitMs,
    nextLaunchAt: pacing.nextLaunchAt,
    committedUsd: pacing.committedUsd,
    pacedAllowanceUsd: pacing.pacedAllowanceUsd,
  });
  rt.ledger.recordShiftEvent({
    shiftId: rt.shift.shiftId,
    eventType: 'pacing_wait',
    detail: pacing.reason,
  });
  const slept = await rt.sleepFn(pacing.waitMs, {
    signal: rt.shiftAbort.signal,
    checkStop: () => checkStopConditions(rt),
    onTick: () => {
      emitHeartbeat(rt, 'pacing_wait', `Even pacing wait until ${pacing.nextLaunchAt ?? 'next slot'}`);
    },
    tickIntervalMs: rt.heartbeatIntervalMs,
  });
  persistShift(rt, {
    pacingWaitsCount: rt.shift.pacingWaitsCount + 1,
    totalPacingWaitMs: rt.shift.totalPacingWaitMs + Math.max(0, rt.now() - waitStart),
  });
  return slept.completed;
}

/**
 * One step of watch mode: pending drift steps, then a due upstream fetch, then a rotating flaky round,
 * and only when none of those has work an idle wait with `watch_idle` heartbeats.
 */
async function watchTurn(rt: ShiftRuntime): Promise<'worked' | 'idle' | 'deadline'> {
  const ex = rt.extras;
  const deadlineMs = Date.parse(rt.shift.deadlineAt);
  if (rt.now() >= deadlineMs) return 'deadline';
  if (ex.driftPending()) {
    emitHeartbeat(rt, 'running_task', 'Watch: drift check of one upstream step');
    await ex.driftStep();
    return 'worked';
  }
  if (ex.fetchDue()) {
    emitHeartbeat(rt, 'running_task', 'Watch: fetching upstream again');
    await ex.fetchAgain();
    return 'worked';
  }
  if (ex.flakyRoundAvailable()) {
    emitHeartbeat(rt, 'running_task', 'Watch: rotating flaky rerun round');
    if (await ex.flakyRound()) return 'worked';
  }
  const sliceMs = Math.max(10, Math.min(rt.heartbeatIntervalMs, deadlineMs - rt.now(), ex.msUntilFetch()));
  const detail = `watch_idle: no drift or flaky work; waiting ${Math.ceil(sliceMs / 1000)}s (waiting is not work)`;
  emitHeartbeat(rt, 'watch_idle', detail);
  appendShiftLog(rt.shiftLogPath, { event: 'watch_idle', waitMs: sliceMs });
  await ex.track('idle', () =>
    rt.sleepFn(sliceMs, {
      signal: rt.shiftAbort.signal,
      checkStop: () => checkStopConditions(rt),
      onTick: () => {
        emitHeartbeat(rt, 'watch_idle', detail);
      },
      tickIntervalMs: rt.heartbeatIntervalMs,
    }),
  );
  return 'idle';
}

async function runShiftLoop(params: {
  readonly rt: ShiftRuntime;
  readonly scout: {
    readonly fullReport: SonarFullRankingReport | null;
    readonly candidates: readonly SonarScoutCandidate[];
    readonly laneACandidates: readonly SonarScoutCandidate[];
    readonly localAnalysis: AnalysisResult | null;
  };
  readonly baseCommit: string;
  readonly openPrs: OpenGitHubPrInfo[];
  readonly completedFindings: Set<string>;
}): Promise<ShiftStatus> {
  const { rt, scout, baseCommit, openPrs, completedFindings } = params;
  const enabledLanes = resolveEnabledLanes(rt.config);
  const flakySuites = enabledLanes.includes('lane_b_flaky_test')
    ? resolveAvailableFlakySuites(rt.repoRoot, rt.config)
    : [];
  let laneCursor = 0;
  let tasksDispatched = 0;
  let driftTurn = true;
  let finalStatus: ShiftStatus = rt.shift.status === 'running' ? 'completed' : rt.shift.status;

  while (!checkStopConditions(rt)) {
    if (rt.config.maxTasks !== undefined && tasksDispatched >= rt.config.maxTasks) {
      rt.stopReason = `Reached maxTasks limit (${rt.config.maxTasks}).`;
      return 'completed';
    }

    // Drift lane: one upstream step on every other turn. It costs no Tirion budget, so it never waits for pacing.
    if (rt.extras.driftEnabled && driftTurn && rt.extras.driftPending()) {
      driftTurn = false;
      emitHeartbeat(rt, 'running_task', 'Drift lane: checking one upstream step');
      await rt.extras.driftStep();
      continue;
    }
    driftTurn = true;

    const pacing = computeCurrentPacing(rt);
    if (
      rt.extras.watchEnabled &&
      (pacing.decision === 'budget_exhausted' || pacing.decision === 'shift_window_ending')
    ) {
      // No repair can start, but a watch shift stays on until its deadline.
      const turn = await watchTurn(rt);
      if (turn === 'deadline') {
        rt.stopReason = 'Watch shift reached its deadline.';
        return 'completed';
      }
      continue;
    }
    if (pacing.decision === 'budget_exhausted') {
      rt.stopReason = pacing.reason;
      appendShiftLog(rt.shiftLogPath, { event: 'budget_exhausted', reason: pacing.reason });
      rt.ledger.recordShiftEvent({
        shiftId: rt.shift.shiftId,
        eventType: 'budget_exhausted',
        detail: pacing.reason,
      });
      return 'stopped_budget_exhausted';
    }
    if (pacing.decision === 'shift_window_ending') {
      rt.stopReason = pacing.reason;
      appendShiftLog(rt.shiftLogPath, { event: 'shift_window_ending', reason: pacing.reason });
      return 'completed';
    }

    const work = pickNextWorkItem({
      rt,
      scout,
      baseCommit,
      openPrs,
      completedFindings,
      enabledLanes,
      laneCursor,
      flakySuites,
    });
    if (work.kind === 'none') {
      const deadlineMs = Date.parse(rt.shift.deadlineAt);
      if (work.earliestBackoffMs !== null && work.earliestBackoffMs < deadlineMs) {
        const waitMs = Math.max(10, work.earliestBackoffMs - rt.now());
        emitHeartbeat(
          rt,
          'backoff_wait',
          `All remaining candidates in backoff; waiting ${Math.ceil(waitMs / 1000)}s`,
        );
        await rt.extras.track('idle', () =>
          rt.sleepFn(waitMs, {
            signal: rt.shiftAbort.signal,
            checkStop: () => checkStopConditions(rt),
            onTick: () => {
              emitHeartbeat(rt, 'backoff_wait', 'Waiting for task backoff window');
            },
            tickIntervalMs: rt.heartbeatIntervalMs,
          }),
        );
        continue;
      }
      if (rt.extras.driftPending()) {
        driftTurn = true;
        continue;
      }
      if (rt.extras.watchEnabled) {
        const turn = await watchTurn(rt);
        if (turn === 'deadline') {
          rt.stopReason = 'Watch shift reached its deadline.';
          return 'completed';
        }
        continue;
      }
      rt.stopReason = 'All eligible scout and work-lane candidates are completed, reused, or quarantined.';
      appendShiftLog(rt.shiftLogPath, { event: 'queue_exhausted', reason: rt.stopReason });
      rt.ledger.recordShiftEvent({
        shiftId: rt.shift.shiftId,
        eventType: 'queue_exhausted',
        detail: rt.stopReason,
      });
      return 'stopped_queue_exhausted';
    }

    laneCursor = work.nextLaneCursor;

    if (work.kind === 'lane_b_suite' && work.flakySuite) {
      tasksDispatched += 1;
      const laneBRes = await runLaneBSuiteTask({
        rt,
        suiteFile: work.flakySuite!,
        baseCommit,
        openPrs,
        completedFindings,
      });
      rt.extras.syncNewPrs();
      if (laneBRes.status === 'stop_shift') {
        finalStatus = rt.shift.status === 'running' ? 'stopped_by_user' : rt.shift.status;
        break;
      }
      continue;
    }

    if (pacing.decision === 'wait_for_pacing') {
      const completedWait = await rt.extras.track('idle', () => waitForPacingSlot(rt, pacing));
      if (!completedWait) break;
      continue;
    }

    tasksDispatched += 1;
    const outcome = await rt.extras.track('repair', () =>
      runSingleCandidateTask({
        rt,
        candidate: work.nextCandidate,
        analysis: work.nextAnalysis!,
        openPrs,
        completedFindings,
      }),
    );
    rt.extras.syncNewPrs();
    if (outcome === 'stop_shift') {
      finalStatus = rt.shift.status === 'running' ? 'stopped_by_user' : rt.shift.status;
      break;
    }
  }

  return finalStatus;
}

function initOrResumeShiftRecord(params: {
  readonly config: ShiftConfig;
  readonly ledger: NightwatchLedgerStore;
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly durationMs: number;
  readonly budgetCapUsd: number;
  readonly perSessionCapUsd: number;
  readonly nowMs: number;
}): { readonly record: ShiftRunRecord; readonly resumed: boolean } {
  const { config, ledger, repoRoot, stateDir, durationMs, budgetCapUsd, perSessionCapUsd, nowMs } =
    params;
  const nowIso = new Date(nowMs).toISOString();
  const existing = config.shiftId
    ? ledger.getShiftRun(config.shiftId)
    : ledger.getActiveShiftRun();

  if (existing && (existing.status === 'running' || existing.status === 'interrupted')) {
    const updated: ShiftRunRecord = {
      ...existing,
      status: 'running',
      stopReason: null,
      endedAt: null,
      resumeCount: existing.resumeCount + 1,
      updatedAt: nowIso,
    };
    ledger.upsertShiftRun(updated);
    return { record: updated, resumed: true };
  }

  const shiftId =
    config.shiftId ??
    `shift_${nowIso.replaceAll(/[-:.TZ]/g, '').slice(0, 14)}_${crypto.randomBytes(3).toString('hex')}`;
  const created: ShiftRunRecord = {
    shiftId,
    repoRoot,
    stateDir,
    status: 'running',
    stopReason: null,
    startedAt: nowIso,
    deadlineAt: new Date(nowMs + durationMs).toISOString(),
    endedAt: null,
    durationMs,
    budgetCapUsd,
    perSessionCapUsd,
    pacingWaitsCount: 0,
    totalPacingWaitMs: 0,
    providerCapCount: 0,
    lastProviderCapReason: null,
    lastProviderCapAt: null,
    tasksAttempted: 0,
    tasksVerified: 0,
    tasksRejected: 0,
    tasksReusedPr: 0,
    resumeCount: 0,
    updatedAt: nowIso,
  };
  ledger.upsertShiftRun(created);
  return { record: created, resumed: false };
}

/**
 * Executes an unattended, restart-safe overnight Nightwatch shift with even spend pacing,
 * per-task timeouts, bounded retries with backoff, poison-task quarantine, ledger heartbeats,
 * graceful Ctrl+C / stop-file shutdown, GitHub/Sonar rate-limit handling, and Morning Report export.
 */
export async function runOvernightShift(config: ShiftConfig): Promise<ShiftRunResult> {
  if (
    config.repairDriver === 'deterministic_test_patch' &&
    process.env.VITEST !== 'true' &&
    config.allowFixtureSmokeMode !== true
  ) {
    throw new Error('Fixture repairs are available only in the test suite or explicit --allow-fixture-smoke mode');
  }
  const durationMs = parseDurationMs(config.duration);
  if (!Number.isFinite(config.budgetUsd) || config.budgetUsd <= 0) {
    throw new Error(`Invalid shift budgetUsd: ${config.budgetUsd}`);
  }
  const perSessionCapUsd = config.perSessionCapUsd ?? Math.min(DEFAULT_PER_SESSION_CAP_USD, config.budgetUsd);
  if (!Number.isFinite(perSessionCapUsd) || perSessionCapUsd <= 0 || perSessionCapUsd > config.budgetUsd) {
    throw new Error(`Invalid perSessionCapUsd: ${perSessionCapUsd} (budgetUsd=${config.budgetUsd})`);
  }

  const repoRoot = path.resolve(config.repoRoot);
  const stateDir = path.resolve(config.stateDir);
  fs.mkdirSync(stateDir, { recursive: true });

  const lock = acquireControllerLock(stateDir);
  const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
  const omega = await OmegaCheckpointEngine.open(stateDir);

  const now = config.nowFn ?? (() => Date.now());
  const sleepFn = config.sleepImpl ?? interruptibleSleep;
  const shiftLogPath = path.join(stateDir, 'shift.log');
  const stopFilePath = path.resolve(config.stopFilePath ?? path.join(stateDir, 'STOP'));
  const heartbeatIntervalMs = Math.max(200, config.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);

  const { record: initialShift, resumed } = initOrResumeShiftRecord({
    config,
    ledger,
    repoRoot,
    stateDir,
    durationMs,
    budgetCapUsd: config.budgetUsd,
    perSessionCapUsd,
    nowMs: now(),
  });

  const shiftAbort = new AbortController();
  const initialHb: ShiftHeartbeatRecord = {
    shiftId: initialShift.shiftId,
    pid: process.pid,
    status: initialShift.status,
    phase: 'starting',
    activeRunId: null,
    activeFindingId: null,
    committedUsd: 0,
    remainingUsd: initialShift.budgetCapUsd,
    pacedAllowanceUsd: initialShift.perSessionCapUsd,
    nextLaunchAt: null,
    detail: resumed ? 'Resuming interrupted shift' : 'Starting overnight shift',
    heartbeatAt: new Date(now()).toISOString(),
  };

  let rtRef: ShiftRuntime | null = null;
  const extras = new ShiftExtras({
    stateDir,
    repoRoot,
    shiftId: initialShift.shiftId,
    ledger,
    now,
    deadlineMs: Date.parse(initialShift.deadlineAt),
    log: (event) => {
      appendShiftLog(shiftLogPath, event);
      try {
        ledger.recordShiftEvent({
          shiftId: initialShift.shiftId,
          eventType: String(event.event ?? 'shift_extra'),
          detail: redactSecrets(JSON.stringify(event)).slice(0, 1000),
        });
      } catch {
        // best-effort
      }
    },
    receiptDirs: config.driftReceiptDirs,
    upstreamUrl: config.driftUpstreamUrl,
    upstreamRef: config.driftUpstreamRef,
    fetch: config.driftFetch,
    watch: config.watch,
    watchIntervalMin: config.watchIntervalMin,
    watchRoundRuns: config.watchRoundRuns,
    flakySuites: resolveEnabledLanes(config).includes('lane_b_flaky_test')
      ? (config.flakySuites ?? DEFAULT_UMAMI_FLAKY_CANDIDATE_SUITES)
      : [],
    flakyTzVariants: config.flakyTzVariants,
    trialRunner: config.watchTrialRunner,
    currentCommit: () => resolveGitHeadCommit(repoRoot),
    shouldStop: () => (rtRef ? checkStopConditions(rtRef) : false),
    heartbeatIntervalMs,
    heartbeat: (detail) => {
      if (rtRef) emitHeartbeat(rtRef, 'running_task', detail);
    },
  });

  const rt: ShiftRuntime = {
    extras,
    config,
    repoRoot,
    stateDir,
    stopFilePath,
    shiftLogPath,
    ledger,
    omega,
    lock,
    shiftAbort,
    now,
    sleepFn,
    pipelineRunner: config.pipelineRunner ?? runNightwatchPipeline,
    maxAttemptsPerTurn: Math.max(1, config.maxAttemptsPerTurn ?? 1),
    maxTaskFailures: Math.max(1, config.maxTaskFailures ?? DEFAULT_MAX_TASK_FAILURES),
    taskTimeoutMs: Math.max(1_000, (config.taskTimeoutSec ?? DEFAULT_TASK_TIMEOUT_SEC) * 1000),
    backoffBaseMs: Math.max(10, config.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS),
    backoffMaxMs: Math.max(10, config.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS),
    heartbeatIntervalMs,
    maxProviderCapRetries: Math.max(0, config.maxProviderCapRetries ?? DEFAULT_MAX_PROVIDER_CAP_RETRIES),
    shift: initialShift,
    currentPhase: 'starting',
    activeRunId: null,
    activeFindingId: null,
    stopRequested: false,
    stopReason: null,
    consecutiveProviderCaps: 0,
    lastHeartbeat: initialHb,
  };
  rtRef = rt;

  let signalCount = 0;
  const onSignal = (sig: NodeJS.Signals) => {
    signalCount += 1;
    rt.stopRequested = true;
    rt.stopReason = `signal:${sig}`;
    rt.shiftAbort.abort();
    appendShiftLog(rt.shiftLogPath, { event: 'signal_received', signal: sig, count: signalCount });
  };
  const onSigInt = () => onSignal('SIGINT');
  const onSigTerm = () => onSignal('SIGTERM');

  if (config.installSignalHandlers !== false) {
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }

  const hbTimer = setInterval(() => {
    checkStopConditions(rt);
    emitHeartbeat(rt, rt.currentPhase, `Periodic heartbeat (phase=${rt.currentPhase})`);
  }, heartbeatIntervalMs);
  hbTimer.unref?.();

  try {
    appendShiftLog(rt.shiftLogPath, {
      event: resumed ? 'shift_resumed' : 'shift_started',
      shiftId: rt.shift.shiftId,
      pid: process.pid,
      resumeCount: rt.shift.resumeCount,
      budgetCapUsd: rt.shift.budgetCapUsd,
      perSessionCapUsd: rt.shift.perSessionCapUsd,
      startedAt: rt.shift.startedAt,
      deadlineAt: rt.shift.deadlineAt,
    });
    rt.ledger.recordShiftEvent({
      shiftId: rt.shift.shiftId,
      eventType: resumed ? 'shift_resumed' : 'shift_started',
      detail: resumed
        ? `Resumed shift ${rt.shift.shiftId} (resume #${rt.shift.resumeCount}) with deadline ${rt.shift.deadlineAt}`
        : `Started shift ${rt.shift.shiftId} for ${Math.round(rt.shift.durationMs / 1000)}s with $${rt.shift.budgetCapUsd.toFixed(2)} cap ($${rt.shift.perSessionCapUsd.toFixed(2)}/session)`,
    });
    emitHeartbeat(rt, 'starting', resumed ? 'Shift resumed after restart' : 'Shift started');

    const orphanedWorkersCleaned = await cleanupOrphanedWorkers(rt);
    const openPrs = fetchOpenPrsSafely(rt);
    const resumedIncompleteRuns = await resumeIncompleteOmegaRuns(rt, openPrs);

    const completedFindings = new Set<string>();
    for (const rcpt of rt.ledger.listReceipts()) {
      completedFindings.add(rcpt.findingFingerprint);
      completedFindings.add(rcpt.findingId);
    }

    await rt.extras.initDrift();

    const scout = await loadScoutCandidates(rt);
    const baseCommit =
      scout.localAnalysis?.baseCommit ??
      (config.scoutLoader || config.scoutRankingPath
        ? scout.fullReport?.analyzedBranchSha ?? resolveGitHeadCommit(repoRoot)
        : resolveGitHeadCommit(repoRoot));

    let finalStatus = await runShiftLoop({
      rt,
      scout,
      baseCommit,
      openPrs,
      completedFindings,
    });

    if (rt.stopRequested && finalStatus === 'completed') {
      finalStatus =
        rt.shift.status === 'stopped_provider_cap' || rt.shift.status === 'stopped_budget_exhausted'
          ? rt.shift.status
          : 'stopped_by_user';
    }

    persistShift(rt, {
      status: finalStatus,
      stopReason: rt.stopReason ?? rt.shift.stopReason ?? 'Shift finished cleanly.',
      endedAt: new Date(now()).toISOString(),
    });
    rt.extras.logAccounting();
    emitHeartbeat(rt, 'reporting', `Generating Morning Report (shift status=${finalStatus})`);

    const savedScoutPath = path.join(stateDir, 'scout-ranking.json');
    const morningJsonPath = path.join(stateDir, 'reports', 'morning-report.json');
    const morningExport = await exportMorningReportArtifacts({
      stateDir,
      scoutRankingPath: fs.existsSync(savedScoutPath) ? savedScoutPath : config.scoutRankingPath,
      shiftBudgetCapUsd: rt.shift.budgetCapUsd,
      jsonOutPath: morningJsonPath,
    });

    const finalPhase: ShiftPhase = finalStatus === 'completed' ? 'completed' : 'stopped';
    const finalHb = emitHeartbeat(rt, finalPhase, rt.shift.stopReason);
    appendShiftLog(rt.shiftLogPath, {
      event: 'shift_finished',
      shiftId: rt.shift.shiftId,
      status: rt.shift.status,
      stopReason: rt.shift.stopReason,
      tasksAttempted: rt.shift.tasksAttempted,
      tasksVerified: rt.shift.tasksVerified,
      tasksRejected: rt.shift.tasksRejected,
      tasksReusedPr: rt.shift.tasksReusedPr,
      morningReportHtmlPath: morningExport.htmlPath,
      morningReportJsonPath: morningExport.jsonPath,
    });
    rt.ledger.recordShiftEvent({
      shiftId: rt.shift.shiftId,
      eventType: 'shift_finished',
      detail: `Shift ended (${rt.shift.status}): ${rt.shift.stopReason ?? 'done'}`,
    });

    const finalSpend = rt.ledger.getTotalCommittedSpendSummary();
    const allTasks = rt.ledger.listTaskStates();
    const acct = rt.extras.accounting;
    const runsExportPaths = config.runsDir
      ? exportRunsDir({
          runsDir: config.runsDir,
          shiftLogPath,
          summaryMarkdown: [
            `# Shift ${rt.shift.shiftId}`,
            '',
            `Status: ${rt.shift.status}. ${rt.shift.stopReason ?? ''}`,
            `Window: ${rt.shift.startedAt} to ${rt.shift.endedAt ?? 'unknown'} (deadline ${rt.shift.deadlineAt}).`,
            `Tasks: ${rt.shift.tasksAttempted} attempted, ${rt.shift.tasksVerified} verified, ${rt.shift.tasksRejected} rejected, ${rt.shift.tasksReusedPr} reused PRs.`,
            '',
            '## Where the time went',
            `- Repairs: ${Math.round(acct.repairMs / 1000)}s`,
            `- Drift checks: ${Math.round(acct.driftMs / 1000)}s`,
            `- Flaky reruns: ${Math.round(acct.flakyMs / 1000)}s`,
            `- Idle waiting: ${Math.round(acct.idleMs / 1000)}s (waiting, not work)`,
            '',
          ].join('\n'),
          morningReportHtmlPath: morningExport.htmlPath,
          morningReportJsonPath: morningExport.jsonPath ?? morningJsonPath,
        })
      : [];

    return {
      shift: rt.shift,
      heartbeat: finalHb,
      spend: {
        budgetCapUsd: rt.shift.budgetCapUsd,
        perSessionCapUsd: rt.shift.perSessionCapUsd,
        totalSettledUsd: finalSpend.totalSettledUsd,
        totalReservedUsd: finalSpend.totalReservedUsd,
        activeUnsettledUsd: finalSpend.activeUnsettledUsd,
        committedUsd: finalSpend.committedUsd,
        remainingUsd: Math.max(0, Number((rt.shift.budgetCapUsd - finalSpend.committedUsd).toFixed(6))),
      },
      quarantinedTasks: allTasks.filter((t) => t.status === 'quarantined'),
      reusedExistingPrs: allTasks.filter((t) => t.status === 'reused_existing_pr'),
      orphanedWorkersCleaned,
      resumedIncompleteRuns,
      timeAccounting: acct,
      runsExportPaths,
      shiftLogPath,
      morningReportHtmlPath: morningExport.htmlPath,
      morningReportJsonPath: morningExport.jsonPath ?? morningJsonPath,
    };
  } finally {
    clearInterval(hbTimer);
    if (config.installSignalHandlers !== false) {
      process.removeListener('SIGINT', onSigInt);
      process.removeListener('SIGTERM', onSigTerm);
    }
    ledger.close();
    omega.close();
    lock.close();
  }
}
