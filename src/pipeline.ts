import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { JsonObject } from '@future-agi/omega-core';
import { freezeIndependentEvidence } from './evidence-freezer.js';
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
  return [
    `## Nightwatch Replay Candidate (${params.prState.toUpperCase()})`,
    ``,
    `- **Run ID:** \`${params.runId}\``,
    `- **Finding:** \`${f.findingId}\` — ${f.title}`,
    `- **File / Symbol:** \`${f.file}:${f.line}\` (\`${f.symbol}\`)`,
    `- **Commits:** \`${params.analysis.baseCommit.slice(0, 12)}\` -> \`${(params.repair.headCommit ?? '').slice(0, 12)}\``,
    `- **Frozen Evidence SHA-256:** \`${params.evidence.evidenceSha256}\``,
    `- **Differential Replay Verdict:** \`${params.replay.differentialVerdict}\` (base reproduced defect: ${!params.replay.base.independentEvidencePassed}, head fixed: ${params.replay.head.independentEvidencePassed}, public protected tests passed: ${params.replay.head.publicTestsPassed})`,
    `- **Protected Tests Preserved:** ${params.replay.protectedTestsAudit.passed} (+${params.replay.protectedTestsAudit.additiveTestFiles.length} additive)`,
    `- **Sonar PR Candidate Gate:** \`${params.sonar.status}\` — ${params.sonar.reason}`,
    ``,
    `### Independent Timezone Audit Note`,
    params.analysis.timezoneAudit.rationale,
  ].join('\n');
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
export async function runNightwatchPipeline(config: PipelineConfig): Promise<PipelineRunSummary> {
  if (config.repairDriver === 'deterministic_test_patch' && process.env.VITEST !== 'true') {
    throw new Error('Fixture repairs are available only in the test suite');
  }
  if (config.runId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(config.runId)) {
    throw new Error('Invalid run identifier');
  }
  fs.mkdirSync(config.stateDir, {recursive:true});
  const lock = new DatabaseSync(path.resolve(config.stateDir, 'controller-lock.sqlite'));
  try {
    try {
      lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    } catch (cause) {
      throw new Error('Cannot acquire exclusive controller lock', {cause});
    }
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

  const processRegistry = new ProcessTreeRegistry();
  const uninstallCleanup = installShutdownCleanup(processRegistry);
  const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
  const omega = await OmegaCheckpointEngine.open(stateDir);

  let omegaRunId = '';
  let claimedStartedAt: string | undefined;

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
      await maybeDelay('analyzed');
      const baseAnalysis = analyzeUmamiRepository(repoRoot);
      const coverageDir = path.join(stateDir, 'v8-coverage', runId);
      const primaryTest = baseAnalysis.publicTestCoverage[0]?.testFile ?? 'src/lib/date.test.ts';
      const liveV8Coverage = await captureLiveV8Coverage({
        worktreeDir: repoRoot,
        reportsDirectory: coverageDir,
        testFile: primaryTest,
        targetFile: baseAnalysis.selectedFinding.file,
        findingLine: baseAnalysis.selectedFinding.line,
        processRegistry,
      });
      analysis = { ...baseAnalysis, liveV8Coverage };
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
      evidence = freezeIndependentEvidence({
        runId,
        stateDir,
        worktreeRootDir,
        analysis,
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
        maxAttempts,
        maxModelRequests,
        attemptTimeoutSec,
        tirionProviderProfile,
        tirionModel,
        repairDriver,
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
      const publicTestFiles = analysis.publicTestCoverage.map((c) => c.testFile);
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

    // STAGE 6: Sonar PR candidate analysis graph evaluation (controller-only credentials; unavailable stays draft)
    let sonar: SonarGateResult;
    if (state.stagePayloads.sonar_evaluated) {
      sonar = state.stagePayloads.sonar_evaluated as unknown as SonarGateResult;
    } else {
      await maybeDelay('sonar_evaluated');
      sonar = await evaluateSonarPrCandidateGate({
        hostUrl: config.sonarHostUrl,
        projectKey: config.sonarProjectKey,
        token: config.sonarToken,
        expectedHeadCommit: repair.headCommit ?? undefined,
      });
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
        };
      }
    }

    // STAGE 7: Idempotent PR candidate staging (SQLite WAL UNIQUE idempotency_key -> ZERO duplicate PRs!)
    let prCandidate: PrCandidateRecord;
    if (state.stagePayloads.pr_staged) {
      prCandidate = state.stagePayloads.pr_staged as unknown as PrCandidateRecord;
    } else {
      await maybeDelay('pr_staged');
      // Keyed by repo + findingFingerprint + baseCommit so kill/resume or re-run never creates duplicates
      const prIdempotencyKey = sha256String(
        `${repoRoot}|${analysis.selectedFinding.fingerprint}|${analysis.baseCommit}`,
      );
      const readiness = evaluateCandidateReadiness({
        replay,
        sonar,
        baseCommit: analysis.baseCommit,
        headCommit: repair.headCommit!,
      });
      const prState: 'draft' | 'ready' = readiness.prState;

      prCandidate = ledger.stagePrCandidateIdempotent({
        idempotencyKey: prIdempotencyKey,
        runId,
        findingId: analysis.selectedFinding.findingId,
        baseCommit: analysis.baseCommit,
        headCommit: repair.headCommit!,
        branchName: repair.branchName,
        prState,
        sonarStatus: sonar.status,
        title: `[Nightwatch] fix(date): ${analysis.selectedFinding.findingId} — prevent NaN/Invalid Date in getOffsetDateRange`,
        bodyMarkdown: buildPrBodyMarkdown({
          runId,
          analysis,
          evidence,
          repair,
          replay,
          sonar,
          prState,
        }),
      });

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
    await processRegistry.terminateAll('pipeline-finalize');
    uninstallCleanup();
    ledger.close();
    omega.close();
  }
}
