import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { JsonObject } from '@future-agi/omega-core';
import { freezeIndependentEvidence, inferLegacyEvidenceKind } from './evidence-freezer.js';
import {
  promoteGitHubDraftPrIfReady,
  publishOrReconcileGitHubDraftPr,
  updateGitHubPrBody,
} from './github-publisher.js';
import { minimizeIndependentInput } from './input-minimizer.js';
import { scoutSonarRepository } from './sonar-scout.js';
import { sha256String } from './isolation.js';
import { NightwatchLedgerStore } from './ledger-store.js';
import { OmegaCheckpointEngine } from './omega-checkpoints.js';
import { evaluateCandidateReadiness, issueCommitBoundReceipt } from './receipt.js';
import { writeNineAmReportArtifacts, type NineAmReportData } from './report-html.js';
import { evaluateSonarPrCandidateGate } from './sonar-gate.js';
import { executeBoundedRepair } from './tirion-runner.js';
import type {
  AnalysisResult,
  CommitBoundReceipt,
  ControllerLockHandle,
  DifferentialReplayResult,
  FrozenEvidenceBundle,
  PipelineConfig,
  PipelineRunSummary,
  PipelineStage,
  PrCandidateRecord,
  RepairOutcome,
  SonarGateResult,
} from './types.js';
import { analyzeUmamiRepository } from './umami-analyzer.js';
import {
  captureLiveV8Coverage,
  runDifferentialReplay,
  runIndependentEvidenceCheck,
} from './verifier.js';
import { installShutdownCleanup, ProcessTreeRegistry } from './win-process-tree.js';
import {
  ensureLocalMirror,
  prepareCleanLocalWorktree,
} from './worktree-manager.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asJson<T>(value: T): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

export function buildPrBodyMarkdown(params: {
  readonly runId: string;
  readonly analysis: AnalysisResult;
  readonly evidence: FrozenEvidenceBundle;
  readonly repair: RepairOutcome;
  readonly replay: DifferentialReplayResult;
  readonly sonar: SonarGateResult;
  readonly prState: 'draft' | 'ready';
}): string {
  const f = params.analysis.selectedFinding;
  const evidenceKind = inferLegacyEvidenceKind({
    evidenceKind: params.replay.evidenceKind ?? params.evidence.evidenceKind,
    ruleId: f.ruleId,
    findingId: f.findingId,
    replayOutput: params.replay.base.independentEvidenceOutput,
  });

  const verificationLine =
    evidenceKind === 'behavioral_replay'
      ? `- **Differential Replay Verdict:** \`${params.replay.differentialVerdict}\` (base reproduced defect: ${!params.replay.base.independentEvidencePassed}, head fixed: ${params.replay.head.independentEvidencePassed}, public protected tests passed: ${params.replay.head.publicTestsPassed})`
      : `- **Verification Result:** static re-check: ${params.replay.differentialVerdict === 'fixed' && params.replay.head.independentEvidencePassed ? 'flagged construct removed' : `verdict ${params.replay.differentialVerdict}`}; public tests ${params.replay.head.publicTestsPassed ? 'pass' : 'fail'}; Sonar gate ${params.sonar.status === 'passed' ? 'OK' : params.sonar.status}`;

  const lines: string[] = [
    `## Nightwatch Replay Candidate (${params.prState.toUpperCase()})`,
    ``,
    `- **Run ID:** \`${params.runId}\``,
    `- **Evidence Kind:** \`${evidenceKind}\``,
    `- **Finding:** \`${f.findingId}\` — ${f.title}`,
    `- **File / Symbol:** \`${f.file}:${f.line}\` (\`${f.symbol}\`)`,
    `- **Commits:** \`${params.analysis.baseCommit.slice(0, 12)}\` -> \`${(params.repair.headCommit ?? '').slice(0, 12)}\``,
    `- **Frozen Evidence SHA-256:** \`${params.evidence.evidenceSha256}\``,
    verificationLine,
    `- **Protected Tests Preserved:** ${params.replay.protectedTestsAudit.passed} (+${params.replay.protectedTestsAudit.additiveTestFiles.length} additive)`,
    `- **Sonar PR Candidate Gate:** \`${params.sonar.status}\`${params.sonar.commitBound && params.sonar.analyzedCommitSha ? ` (SHA-bound to \`${params.sonar.analyzedCommitSha.slice(0, 12)}\`)` : ''} — ${params.sonar.reason}`,
  ];
  if (f.source === 'sonarcloud') {
    lines.push('', '### SonarCloud Metadata');
    lines.push(`- **Rule ID:** \`${f.ruleId}\``);
    if (f.sonarIssueKey) lines.push(`- **SonarCloud Issue:** \`${f.sonarIssueKey}\``);
    if (f.relatedSonarIssueKeys?.length) lines.push(`- **Related Issues:** ${f.relatedSonarIssueKeys.map((k) => `\`${k}\``).join(', ')}`);
    if (f.sonarIssueUrl) lines.push(`- **SonarCloud URL:** ${f.sonarIssueUrl}`);
    if (params.analysis.sonarScout) {
      const scout = params.analysis.sonarScout;
      lines.push(`- **Scout Triage:** ${scout.totalOpenIssues} total open issues, ${scout.rejected.securityOrHotspot} security/hotspot rejected, ${scout.rejected.sensitiveFile} sensitive file rejected`);
    }
  }
  if (params.analysis.liveV8Coverage?.available) {
    const cov = params.analysis.liveV8Coverage;
    lines.push('', '### Live V8 Coverage');
    lines.push(`- **Target File:** \`${cov.targetFile}\``);
    lines.push(`- **Finding Line:** ${cov.findingLine} (line hits: ${cov.lineHits ?? 0})`);
    lines.push(`- **Statements:** ${cov.coveredStatements}/${cov.totalStatements} covered`);
    lines.push(`- **Detail:** ${cov.detail}`);
  }
  if (params.evidence.minimization) {
    const m = params.evidence.minimization;
    const isLegacyProxy =
      (m.strategy as string) === 'binary_search_string_length' ||
      (m.seedInput === '30000' &&
        typeof m.baseObservedFailure === 'string' &&
        m.baseObservedFailure.includes('"repeatCount"') &&
        m.baseObservedFailure.includes('"threshold":10'));
    lines.push('', '### Automatic Input Minimization');
    if (isLegacyProxy) {
      lines.push('- **Status:** `not_applicable`');
      lines.push('- **Reason:** Legacy proxy-timing record (verifier 0.1.0) discarded; not measured against target repository code.');
    } else if (m.status === 'not_applicable' || m.strategy === 'not_applicable') {
      lines.push('- **Status:** `not_applicable`');
      lines.push(`- **Reason:** ${m.notApplicableReason ?? m.oracleDescription}`);
    } else if (m.strategy === 's8786_superlinear_growth' && m.s8786Growth) {
      const g = m.s8786Growth;
      lines.push(`- **Strategy:** \`${m.strategy}\` (probe mode: \`${g.probeMode}\`)`);
      lines.push(`- **Target:** \`${g.targetLabel}\` (regex \`${g.regexLiteral}\`)`);
      lines.push(`- **Adversarial Input Template:** \`${g.inputTemplate}\``);
      lines.push(
        `- **Measured Timing Ladder (5-run medians):** ${g.measurements.map((pt) => `n=${pt.inputLength}: ${pt.medianMs.toFixed(2)}ms`).join(', ')}`,
      );
      lines.push(`- **Median Growth Ratio:** ${g.medianGrowthRatio}x (ratios: [${g.growthRatios.map((r) => `${r}x`).join(', ')}])`);
      lines.push(`- **Evaluations:** ${m.evaluationsCount}`);
    } else {
      lines.push(`- **Strategy:** \`${m.strategy}\``);
      lines.push(`- **Seed \u2192 Minimal:** \`${m.seedInput}\` \u2192 \`${m.minimalInput}\``);
      if (m.minimalBoundaryNeighbor !== null) lines.push(`- **Boundary Neighbor:** \`${m.minimalBoundaryNeighbor}\``);
      lines.push(`- **Evaluations:** ${m.evaluationsCount}`);
      lines.push(`- **Path Lines Hit:** ${m.pathLinesHit.join(', ')}`);
    }
  }
  if (params.analysis.timezoneAudit) {
    lines.push('', '### Independent Timezone Audit Note', params.analysis.timezoneAudit.rationale);
  }
  return lines.join('\n');
}

/**
 * Runs or resumes a durable Nightwatch Replay pipeline using:
 * - `@future-agi/omega-core` `SqliteDurableRunStore` as authoritative checkpoint store
 * - SQLite WAL ledger for frozen evidence, prelaunch spend reservations, repair attempts,
 *   and idempotent PR candidate staging (preventing duplicate PRs across kill/resume)
 * - Windows process-tree registry & cleanup hooks
 */
import { DatabaseSync } from 'node:sqlite';

// Local OS-backed exclusion only. No workflow state lives in the lock database.
// A forced process exit releases SQLite's writer lock without a PID timeout.
export function acquireControllerLock(stateDir: string): ControllerLockHandle {
  const resolvedDir = path.resolve(stateDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const lockPath = path.resolve(resolvedDir, 'controller-lock.sqlite');
  const lock = new DatabaseSync(lockPath);
  let closed = false;
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
  } catch (cause) {
    lock.close();
    throw new Error('Cannot acquire exclusive controller lock', { cause });
  }
  return {
    stateDir: resolvedDir,
    lockPath,
    close(): void {
      if (closed) return;
      closed = true;
      try {
        lock.exec('ROLLBACK');
      } catch {
        // ignore rollback error on close
      }
      lock.close();
    },
  };
}

export async function runNightwatchPipeline(config: PipelineConfig): Promise<PipelineRunSummary> {
  if (config.repairDriver === 'deterministic_test_patch' && process.env.VITEST !== 'true') {
    throw new Error('Fixture repairs are available only in the test suite');
  }
  if (config.runId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(config.runId)) {
    throw new Error('Invalid run identifier');
  }
  const resolvedState = path.resolve(config.stateDir);
  if (
    config.existingControllerLock &&
    path.resolve(config.existingControllerLock.stateDir) === resolvedState
  ) {
    return await runExclusivePipeline(config);
  }
  const lock = acquireControllerLock(resolvedState);
  try {
    return await runExclusivePipeline(config);
  } finally {
    lock.close();
  }
}

async function runExclusivePipeline(config: PipelineConfig): Promise<PipelineRunSummary> {
  const repoRoot = path.resolve(config.repoRoot);
  const stateDir = path.resolve(config.stateDir);
  fs.mkdirSync(stateDir, { recursive: true });

  const runId = config.runId ?? `nw_${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}_${crypto.randomBytes(3).toString('hex')}`;
  const maxBudgetUsd = config.maxBudgetUsd ?? 1.0;
  const perAttemptReserveUsd = config.perAttemptReserveUsd ?? 0.35;
  const maxAttempts = config.maxAttempts ?? 2;
  const maxModelRequests = config.maxModelRequests ?? 12;
  const attemptTimeoutSec = config.attemptTimeoutSec ?? 120;
  const tirionProviderProfile = config.tirionProviderProfile ?? 'claude_code';
  const tirionModel = config.tirionModel ?? 'claude-haiku-4-5-20251001';
  const repairDriver = config.repairDriver ?? 'tirion';

  const processRegistry = new ProcessTreeRegistry({
    onRegister: config.onProcessRegistered,
    onUnregister: config.onProcessUnregistered,
  });
  const uninstallCleanup =
    config.manageProcessSignals === false
      ? () => {}
      : installShutdownCleanup(processRegistry);
  const onAbortSignal = () => {
    void processRegistry.terminateAll('pipeline-abort-signal');
  };
  config.abortSignal?.addEventListener('abort', onAbortSignal, { once: true });
  const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
  const omega = await OmegaCheckpointEngine.open(stateDir);

  let omegaRunId = '';
  let claimedStartedAt: string | undefined;

  const assertNotAborted = () => {
    if (config.abortSignal?.aborted) {
      throw new Error('Pipeline aborted by shift timeout or stop signal.');
    }
  };

  const maybeDelay = async (stage: PipelineStage) => {
    const ms = config.stageDelayMs?.[stage];
    if (ms && ms > 0) {
      await sleep(ms);
    }
  };

  try {
    const workerId = `controller_pid_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
    const { record: initialRecord } = await omega.ensureRun(runId, repoRoot, {
      stateDir,
      maxBudgetUsd,
      maxAttempts,
      repairDriver,
    });
    omegaRunId = initialRecord.id;

    // Claim or recover stale/killed run atomically in Omega SqliteDurableRunStore
    const { record: claimedRecord, recoveredFromCrash } = await omega.claimOrRecover(
      omegaRunId,
      workerId,
      { recoverIfRunning: true },
    );
    claimedStartedAt = claimedRecord.startedAt;

    let state = omega.extractState(claimedRecord);
    const resumedFromStage =
      recoveredFromCrash || state.completedStages.length > 0 ? state.lastCompletedStage : null;

    if (claimedRecord.status === 'succeeded') {
      const reportJsonPath = path.join(stateDir, 'reports', runId, 'report.json');
      const reportHtmlPath = path.join(stateDir, 'reports', runId, 'report.html');
      const existing = fs.existsSync(reportJsonPath)
        ? (JSON.parse(fs.readFileSync(reportJsonPath, 'utf8')) as NineAmReportData)
        : undefined;
      return {
        runId,
        omegaRunId,
        status: 'succeeded',
        resumedFromStage: state.lastCompletedStage,
        completedStages: state.completedStages,
        analysis: existing?.analysis,
        evidence: existing?.evidence,
        repair: existing?.repair,
        replay: existing?.replay,
        sonar: existing?.sonar,
        prCandidate: existing?.prCandidate,
        receipt: existing?.receipt,
        reportHtmlPath: fs.existsSync(reportHtmlPath) ? reportHtmlPath : undefined,
        reportJsonPath: fs.existsSync(reportJsonPath) ? reportJsonPath : undefined,
      };
    }

    const checkpointAndCheckStop = async (
      stage: PipelineStage,
      payload: JsonObject,
    ): Promise<boolean> => {
      const updated = await omega.checkpointStage(omegaRunId, stage, payload);
      await omega.heartbeat(omegaRunId, claimedStartedAt);
      state = omega.extractState(updated);
      return config.stopAfterStage === stage;
    };

    // STAGE 1: Analyze target Umami repo (read-only!) + live V8 public coverage probe
    let analysis: AnalysisResult;
    if (state.stagePayloads.analyzed) {
      analysis = state.stagePayloads.analyzed as unknown as AnalysisResult;
    } else {
      assertNotAborted();
      await maybeDelay('analyzed');
      let baseAnalysis: AnalysisResult;
      if (config.preselectedAnalysis) {
        baseAnalysis = config.preselectedAnalysis;
      } else {
        const useSonarScout = config.findingSource === 'sonarcloud' || (config.findingSource === undefined && Boolean(config.sonarProjectKey));
        if (useSonarScout) {
          baseAnalysis = await scoutSonarRepository({
            repoRoot,
            hostUrl: config.sonarHostUrl,
            projectKey: config.sonarProjectKey,
            branch: config.sonarBranch,
            token: config.sonarToken,
            preferredRule: config.preferredSonarRule,
            preferredFile: config.preferredTargetFile,
            fetchImpl: config.fetchImpl,
          });
        } else {
          baseAnalysis = analyzeUmamiRepository(repoRoot);
        }
      }
      if (baseAnalysis.liveV8Coverage) {
        analysis = baseAnalysis;
      } else {
        const coverageDir = path.join(stateDir, 'v8-coverage', runId);
        const primaryTest = baseAnalysis.selectedFinding.targetTestFile ?? baseAnalysis.publicTestCoverage[0]?.testFile ?? 'src/lib/date.test.ts';
        const liveV8Coverage = await captureLiveV8Coverage({
          worktreeDir: repoRoot,
          reportsDirectory: coverageDir,
          testFile: primaryTest,
          targetFile: baseAnalysis.selectedFinding.file,
          findingLine: baseAnalysis.selectedFinding.line,
          processRegistry,
        });
        analysis = { ...baseAnalysis, liveV8Coverage };
      }
      if (await checkpointAndCheckStop('analyzed', asJson(analysis))) {
        return {
          runId,
          omegaRunId,
          status: 'interrupted',
          resumedFromStage,
          completedStages: state.completedStages,
          analysis,
        };
      }
    }

    // STAGE 2: Minimize & freeze independent evidence strictly OUTSIDE editable worktree
    let evidence: FrozenEvidenceBundle;
    if (state.stagePayloads.evidence_frozen) {
      evidence = state.stagePayloads.evidence_frozen as unknown as FrozenEvidenceBundle;
    } else {
      await maybeDelay('evidence_frozen');
      const worktreeRootDir = path.resolve(stateDir, 'worktrees');
      const minimization = await minimizeIndependentInput({ repoRoot, finding: analysis.selectedFinding, processRegistry });
      evidence = freezeIndependentEvidence({
        runId,
        stateDir,
        worktreeRootDir,
        analysis,
        minimization,
      });
      ledger.saveEvidenceBundle(evidence);
      if (await checkpointAndCheckStop('evidence_frozen', asJson(evidence))) {
        return {
          runId,
          omegaRunId,
          status: 'interrupted',
          resumedFromStage,
          completedStages: state.completedStages,
          analysis,
          evidence,
        };
      }
    }

    // STAGE 3: Prepare clean local git worktree from local mirror (never mutates ../umami-reference)
    let worktreeInfo: { mirrorDir: string; worktreeDir: string; branchName: string; baseCommit: string };
    if (state.stagePayloads.worktree_prepared) {
      const saved = state.stagePayloads.worktree_prepared as unknown as typeof worktreeInfo;
      worktreeInfo = prepareCleanLocalWorktree({
        repoRoot,
        stateDir,
        runId,
        baseCommit: saved.baseCommit,
        resetIfExists: false,
      });
    } else {
      await maybeDelay('worktree_prepared');
      worktreeInfo = prepareCleanLocalWorktree({
        repoRoot,
        stateDir,
        runId,
        baseCommit: analysis.baseCommit,
        resetIfExists: true,
      });
      if (await checkpointAndCheckStop('worktree_prepared', asJson(worktreeInfo))) {
        return {
          runId,
          omegaRunId,
          status: 'interrupted',
          resumedFromStage,
          completedStages: state.completedStages,
          analysis,
          evidence,
        };
      }
    }

    // STAGE 4: Bounded headless Tirion repair with SQLite WAL prelaunch spend reservation
    let repair: RepairOutcome;
    if (state.stagePayloads.repaired) {
      repair = state.stagePayloads.repaired as unknown as RepairOutcome;
    } else {
      assertNotAborted();
      await maybeDelay('repaired');
      repair = await executeBoundedRepair({
        runId,
        worktreeDir: worktreeInfo.worktreeDir,
        branchName: worktreeInfo.branchName,
        baseCommit: analysis.baseCommit,
        stateDir,
        analysis,
        evidence,
        ledger,
        processRegistry,
        maxBudgetUsd,
        perAttemptReserveUsd,
        shiftBudgetCapUsd: config.shiftBudgetCapUsd,
        maxAttempts,
        maxModelRequests,
        attemptTimeoutSec,
        tirionProviderProfile,
        tirionModel,
        repairDriver,
        abortSignal: config.abortSignal,
        quickVerify: async (wtDir) => {
          const r = await runIndependentEvidenceCheck({
            worktreeDir: wtDir,
            evidence,
            processRegistry,
          });
          return { passed: r.passed, output: r.output };
        },
      });

      if (!repair.succeeded || !repair.headCommit) {
        const lastErr =
          repair.attempts[repair.attempts.length - 1]?.errorSummary ?? 'Repair attempts exhausted.';
        await omega.markFailed(omegaRunId, lastErr, asJson(repair));
        return {
          runId,
          omegaRunId,
          status: 'failed',
          resumedFromStage,
          completedStages: state.completedStages,
          analysis,
          evidence,
          repair,
        };
      }

      if (await checkpointAndCheckStop('repaired', asJson(repair))) {
        return {
          runId,
          omegaRunId,
          status: 'interrupted',
          resumedFromStage,
          completedStages: state.completedStages,
          analysis,
          evidence,
          repair,
        };
      }
    }

    // STAGE 5: Independent Differential Replay (baseCommit FAIL -> headCommit PASS + protected public tests)
    let replay: DifferentialReplayResult;
    if (state.stagePayloads.verified) {
      replay = state.stagePayloads.verified as unknown as DifferentialReplayResult;
    } else {
      await maybeDelay('verified');
      const mirrorDir = ensureLocalMirror(repoRoot, stateDir);
      const publicTestFiles = Array.from(new Set([
        ...(analysis.selectedFinding.targetTestFile ? [analysis.selectedFinding.targetTestFile] : []),
        ...analysis.publicTestCoverage.map((c) => c.testFile),
      ]));
      replay = await runDifferentialReplay({
        runId,
        mirrorDir,
        repoRoot,
        stateDir,
        baseCommit: analysis.baseCommit,
        headCommit: repair.headCommit!,
        evidence,
        protectedTestsAudit: repair.protectedTestsAudit,
        publicTestFiles,
        processRegistry,
      });
      ledger.recordReplay(replay);

      if (replay.differentialVerdict !== 'fixed') {
        const reason = `Differential replay verdict was "${replay.differentialVerdict}" (expected "fixed").`;
        await omega.markFailed(omegaRunId, reason, asJson(replay));
        return {
          runId,
          omegaRunId,
          status: 'failed',
          resumedFromStage,
          completedStages: state.completedStages,
          analysis,
          evidence,
          repair,
          replay,
        };
      }

      if (await checkpointAndCheckStop('verified', asJson(replay))) {
        return {
          runId,
          omegaRunId,
          status: 'interrupted',
          resumedFromStage,
          completedStages: state.completedStages,
          analysis,
          evidence,
          repair,
          replay,
        };
      }
    }

    // STAGE 6: Idempotent PR candidate staging (runs BEFORE sonar_evaluated!)
    let prCandidate: PrCandidateRecord;
    if (state.stagePayloads.pr_staged) {
      prCandidate = state.stagePayloads.pr_staged as unknown as PrCandidateRecord;
    } else {
      await maybeDelay('pr_staged');
      const prIdempotencyKey = sha256String(
        `${repoRoot}|${analysis.selectedFinding.fingerprint}|${analysis.baseCommit}`,
      );
      const f = analysis.selectedFinding;
      let title: string;
      if (f.ruleId === 'typescript:S7767') {
        title = '[Nightwatch] fix(format): replace ~~ with Math.trunc in parseTime (typescript:S7767)';
      } else if (f.findingId === 'UMAMI-DATE-001') {
        title = '[Nightwatch] fix(date): UMAMI-DATE-001 — prevent NaN/Invalid Date in getOffsetDateRange';
      } else {
        title = `[Nightwatch] fix(${path.posix.basename(f.file, path.posix.extname(f.file))}): resolve ${f.ruleId} in ${f.symbol}`;
      }
      const placeholderSonar: SonarGateResult = {
        status: 'unavailable',
        graphAvailable: false,
        commitBound: false,
        expectedHeadCommit: repair.headCommit ?? null,
        analyzedCommitSha: null,
        hostUrl: config.sonarHostUrl ?? null,
        projectKey: config.sonarProjectKey ?? null,
        pullRequestKey: null,
        qualityGateStatus: null,
        reason: 'Awaiting candidate SHA-bound Sonar analysis.',
        recommendedPrState: 'draft',
        checkedAt: new Date().toISOString(),
      };
      const initialBody = buildPrBodyMarkdown({
        runId, analysis, evidence, repair, replay, sonar: placeholderSonar, prState: 'draft',
      });
      const shouldPublishGitHub =
        config.publishMode === 'local' ? false : Boolean(config.githubPublishRepo);
      if (shouldPublishGitHub && config.githubPublishRepo) {
        const ghRes = publishOrReconcileGitHubDraftPr({
          repoFullName: config.githubPublishRepo,
          baseBranch: config.githubBaseBranch ?? 'master',
          branchName: repair.branchName,
          worktreeDir: repair.worktreeDir,
          baseCommit: analysis.baseCommit,
          headCommit: repair.headCommit!,
          title,
          bodyMarkdown: initialBody,
          reconcileOnly: config.githubReconcileOnly === true,
        });
        prCandidate = ledger.stagePrCandidateIdempotent({
          idempotencyKey: prIdempotencyKey,
          runId,
          findingId: f.findingId,
          baseCommit: analysis.baseCommit,
          headCommit: repair.headCommit!,
          branchName: repair.branchName,
          prState: ghRes.isDraft ? 'draft' : 'ready',
          sonarStatus: 'unavailable',
          title,
          bodyMarkdown: initialBody,
          publishMode: 'github_draft_pr',
          prNumber: ghRes.prNumber,
          prUrl: ghRes.prUrl,
          repoFullName: ghRes.repoFullName,
          reconciled: ghRes.reconciled,
        });
        prCandidate = { ...prCandidate, createdNew: ghRes.createdNew };
      } else {
        prCandidate = ledger.stagePrCandidateIdempotent({
          idempotencyKey: prIdempotencyKey,
          runId,
          findingId: f.findingId,
          baseCommit: analysis.baseCommit,
          headCommit: repair.headCommit!,
          branchName: repair.branchName,
          prState: 'draft',
          sonarStatus: 'unavailable',
          title,
          bodyMarkdown: initialBody,
          publishMode: 'local_staged',
        });
      }
      if (await checkpointAndCheckStop('pr_staged', asJson(prCandidate))) {
        return {
          runId,
          omegaRunId,
          status: 'interrupted',
          resumedFromStage,
          completedStages: state.completedStages,
          analysis,
          evidence,
          repair,
          replay,
          prCandidate,
        };
      }
    }

    // STAGE 7: Sonar gate evaluation (runs AFTER pr_staged)
    let sonar: SonarGateResult;
    if (state.stagePayloads.sonar_evaluated) {
      sonar = state.stagePayloads.sonar_evaluated as unknown as SonarGateResult;
      // Restore post-sonar prCandidate from ledger
      const prIdempotencyKey = sha256String(`${repoRoot}|${analysis.selectedFinding.fingerprint}|${analysis.baseCommit}`);
      const updated = ledger.listPrCandidates().find((c) => c.idempotencyKey === prIdempotencyKey);
      if (updated) prCandidate = updated;
    } else {
      await maybeDelay('sonar_evaluated');
      sonar = await evaluateSonarPrCandidateGate({
        hostUrl: config.sonarHostUrl ?? (analysis.source === 'sonarcloud' ? 'https://sonarcloud.io' : undefined),
        projectKey: config.sonarProjectKey ?? analysis.selectedFinding.sonarProjectKey,
        token: config.sonarToken,
        pullRequestKey: prCandidate.prNumber ? String(prCandidate.prNumber) : undefined,
        expectedHeadCommit: repair.headCommit ?? undefined,
        pollAttempts: config.sonarPollAttempts,
        pollIntervalMs: config.sonarPollIntervalMs,
        initialDelayMs: config.sonarInitialDelayMs,
        signal: config.abortSignal,
        fetchImpl: config.fetchImpl,
      });
      const readiness = evaluateCandidateReadiness({
        replay,
        sonar,
        baseCommit: analysis.baseCommit,
        headCommit: repair.headCommit!,
      });
      const finalPrState: 'draft' | 'ready' =
        readiness.ready && config.allowPromoteReady === true && config.githubReconcileOnly !== true
          ? 'ready'
          : 'draft';
      if (finalPrState === 'ready' && prCandidate.publishMode === 'github_draft_pr' && prCandidate.prNumber && prCandidate.repoFullName) {
        promoteGitHubDraftPrIfReady({ repoFullName: prCandidate.repoFullName, prNumber: prCandidate.prNumber, readiness });
      }
      const finalBody = buildPrBodyMarkdown({ runId, analysis, evidence, repair, replay, sonar, prState: finalPrState });
      if (
        prCandidate.publishMode === 'github_draft_pr' &&
        prCandidate.prNumber &&
        prCandidate.repoFullName &&
        config.githubReconcileOnly !== true
      ) {
        try {
          updateGitHubPrBody({
            repoFullName: prCandidate.repoFullName,
            prNumber: prCandidate.prNumber,
            bodyMarkdown: finalBody,
            cwd: repair.worktreeDir,
          });
        } catch {
          // Non-fatal: PR body refresh failure must not lose the verified receipt
        }
      }
      ledger.updatePrCandidateEvaluation(prCandidate.idempotencyKey, { prState: finalPrState, sonarStatus: sonar.status, bodyMarkdown: finalBody });
      prCandidate = { ...prCandidate, prState: finalPrState, sonarStatus: sonar.status, bodyMarkdown: finalBody };
      if (await checkpointAndCheckStop('sonar_evaluated', asJson(sonar))) {
        return {
          runId,
          omegaRunId,
          status: 'interrupted',
          resumedFromStage,
          completedStages: state.completedStages,
          analysis,
          evidence,
          repair,
          replay,
          sonar,
          prCandidate,
        };
      }
    }

    // STAGE 8: Issue commit-bound receipt (base/head/verifierVersion + Omega Proof Receipt)
    let receipt: CommitBoundReceipt;
    if (state.stagePayloads.receipt_bound) {
      receipt = state.stagePayloads.receipt_bound as unknown as CommitBoundReceipt;
    } else {
      await maybeDelay('receipt_bound');
      const spend = ledger.getSpendSummary(runId);
      receipt = await issueCommitBoundReceipt({
        runId,
        omegaRunId,
        omegaEngine: omega,
        analysis,
        evidence,
        repair,
        replay,
        sonar,
        prCandidate,
        spendSummary: {
          maxBudgetUsd,
          totalReservedUsd: spend.totalReservedUsd,
          totalSettledUsd: spend.totalSettledUsd,
          attemptsUsed: spend.attemptsUsed,
          maxAttempts,
        },
      });
      ledger.saveReceipt(receipt);

      if (await checkpointAndCheckStop('receipt_bound', asJson(receipt))) {
        return {
          runId,
          omegaRunId,
          status: 'interrupted',
          resumedFromStage,
          completedStages: state.completedStages,
          analysis,
          evidence,
          repair,
          replay,
          sonar,
          prCandidate,
          receipt,
        };
      }
    }

    // STAGE 9: Render 9AM HTML report with live Replay action
    await maybeDelay('report_rendered');
    const latestOmegaRec = (await omega.getByOmegaId(omegaRunId)) ?? claimedRecord;
    const reportData: NineAmReportData = {
      runId,
      omegaRunId,
      generatedAt: new Date().toISOString(),
      stateDir,
      analysis,
      evidence,
      repair,
      replay,
      replayHistory: ledger.listReplays(runId),
      sonar,
      prCandidate,
      receipt,
      omegaCheckpoints: latestOmegaRec.checkpoints,
    };

    const { htmlPath, jsonPath } = writeNineAmReportArtifacts(stateDir, reportData);
    await checkpointAndCheckStop('report_rendered', {
      htmlPath,
      jsonPath,
    });

    await omega.markSucceeded(omegaRunId, {
      runId,
      baseCommit: receipt.baseCommit,
      headCommit: receipt.headCommit,
      receiptId: receipt.receiptId,
      receiptDigest: receipt.receiptDigest,
      prState: prCandidate.prState,
      prIdempotencyKey: prCandidate.idempotencyKey,
      reportHtmlPath: htmlPath,
    });

    return {
      runId,
      omegaRunId,
      status: 'succeeded',
      resumedFromStage,
      completedStages: state.completedStages,
      analysis,
      evidence,
      repair,
      replay,
      sonar,
      prCandidate,
      receipt,
      reportHtmlPath: htmlPath,
      reportJsonPath: jsonPath,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (omegaRunId) {
      try {
        await omega.markFailed(omegaRunId, message);
      } catch {
        // ignore secondary error
      }
    }
    throw err;
  } finally {
    config.abortSignal?.removeEventListener('abort', onAbortSignal);
    await processRegistry.terminateAll('pipeline-finalize');
    uninstallCleanup();
    ledger.close();
    omega.close();
  }
}
