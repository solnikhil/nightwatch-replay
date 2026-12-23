/**
 * Freezes the evidence for one finding before any repair worker starts: rerun statistics (Lane B), a validated
 * additive test (Lane A), or otherwise a static re-check with a minimized input.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { freezeIndependentEvidence } from './evidence-freezer.js';
import { makeNotApplicableMinimization, minimizeIndependentInput } from './input-minimizer.js';
import {
  authorAdditiveTestWithTirion,
  deriveProposedAdditiveTestPath,
  evaluateLaneAExpectedBehaviorSufficiency,
  freezeAdditiveEvidenceBundle,
  generateRuleGenericAdditiveTest,
  requiresIndependentBehaviorSource,
  validateAdditiveRegressionTest,
  validateAdditiveTestProvenancePolicy,
  type AuthoredAdditiveTestDraft,
} from './lane-a-additive-test.js';
import { buildRerunStatisticsEvidence, freezeFlakyEvidenceBundle } from './lane-b-flaky-test.js';
import type { NightwatchLedgerStore } from './ledger-store.js';
import type {
  AnalysisResult,
  FlakyDiagnosisRecord,
  FrozenEvidenceBundle,
  PipelineConfig,
  StaticFinding,
} from './types.js';
import { isBugRule } from './sonar-bug-target.js';
import type { ProcessTreeRegistry } from './win-process-tree.js';

export type EvidencePrepConfig = Pick<
  PipelineConfig,
  'laneAAuthoredTest' | 'publishMode' | 'githubPublishRepo' | 'abortSignal' | 'laneBCandidateReruns' | 'shiftBudgetCapUsd'
>;

export interface EvidencePrepParams {
  readonly runId: string;
  /** Override the authoring ledger/result ID without changing the evidence ID. */
  readonly authorRunId?: string;
  /** Prepare free evidence only, so a controller can check the base before allocating a paid session. */
  readonly deferPaidAuthoring?: boolean;
  /** A Scout diagnosis already recorded in the ledger; enrich that same row with its evidence path. */
  readonly flakyDiagnosisId?: string;
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly analysis: AnalysisResult;
  readonly config: EvidencePrepConfig;
  readonly repairDriver: 'tirion' | 'deterministic_test_patch';
  readonly perAttemptReserveUsd: number;
  readonly tirionProviderProfile: string;
  readonly tirionModel: string;
  readonly maxModelRequests: number;
  readonly attemptTimeoutSec: number;
  readonly ledger: NightwatchLedgerStore;
  readonly processRegistry: ProcessTreeRegistry;
}

export interface PreparedEvidence {
  readonly evidence: FrozenEvidenceBundle;
  readonly analysis: AnalysisResult;
  readonly diagnosisOnly: boolean;
  readonly paidAuthoringDeferred?: boolean;
}

export async function prepareStageTwoEvidence(params: EvidencePrepParams): Promise<PreparedEvidence> {
  const selected = params.analysis.selectedFinding;
  if (selected.workLane === 'lane_b_flaky_test' && selected.flakyDetection && selected.flakyDiagnosis) {
    return prepareFlaky(params, selected.flakyDetection, selected.flakyDiagnosis);
  }
  if (selected.workLane === 'lane_a_additive_test') return prepareAdditive(params, selected);
  if (isBugRule(selected.ruleId)) return freezeStatic(params, undefined);

  const minimization = await minimizeIndependentInput({
    repoRoot: params.repoRoot,
    finding: selected,
    processRegistry: params.processRegistry,
  });
  return freezeStatic(params, minimization);
}

function worktreeRoot(params: EvidencePrepParams): string {
  return path.resolve(params.stateDir, 'worktrees');
}

function freezeStatic(
  params: EvidencePrepParams,
  minimization: Parameters<typeof freezeIndependentEvidence>[0]['minimization'],
): PreparedEvidence {
  const evidence = freezeIndependentEvidence({
    runId: params.runId,
    stateDir: params.stateDir,
    worktreeRootDir: worktreeRoot(params),
    analysis: params.analysis,
    minimization,
  });
  params.ledger.saveEvidenceBundle(evidence);
  return { evidence, analysis: params.analysis, diagnosisOnly: false };
}

function prepareFlaky(
  params: EvidencePrepParams,
  detection: NonNullable<StaticFinding['flakyDetection']>,
  diagnosis: NonNullable<StaticFinding['flakyDiagnosis']>,
): PreparedEvidence {
  const evidence = freezeFlakyEvidenceBundle({
    runId: params.runId,
    stateDir: params.stateDir,
    worktreeRootDir: worktreeRoot(params),
    analysis: params.analysis,
    detection,
    diagnosis,
    candidateRuns: params.config.laneBCandidateReruns,
  });
  params.ledger.saveEvidenceBundle(evidence);

  const diagnosisOnly = !diagnosis.repairEligible;
  const diagRecord: FlakyDiagnosisRecord = {
    diagnosisId: params.flakyDiagnosisId ?? `diag_${crypto.randomBytes(6).toString('hex')}`,
    runId: params.runId,
    suiteFile: detection.suiteFile,
    baseCommit: params.analysis.baseCommit,
    classification: detection.classification,
    rootCauseLocation: diagnosis.rootCauseLocation,
    repairEligible: diagnosis.repairEligible,
    diagnosisOnly,
    evidenceKind: 'rerun_statistics',
    rerunStatistics:
      evidence.rerunStatistics ??
      buildRerunStatisticsEvidence({ detection, diagnosis, candidateRuns: 0, candidateFailures: 0, diagnosisOnly }),
    diagnosisMarkdownPath: path.join(evidence.evidenceDir, 'diagnosis.md'),
    createdAt: new Date().toISOString(),
  };
  params.ledger.saveFlakyDiagnosis(diagRecord);
  return { evidence, analysis: params.analysis, diagnosisOnly };
}

async function prepareAdditive(params: EvidencePrepParams, selected: StaticFinding): Promise<PreparedEvidence> {
  const downgradeToStatic = (reason: string) => freezeStatic(params, makeNotApplicableMinimization(selected, reason));

  // Fail-closed: ordering/formatting preference rules (e.g. S2871) require a recorded
  // independent consumer/doc source before qualifying as behavioral_replay.
  if (requiresIndependentBehaviorSource(selected.ruleId) && !params.config.laneAAuthoredTest?.independentBehaviorSource) {
    return downgradeToStatic(
      `Downgraded to static_recheck: ${selected.ruleId} flags an ordering/formatting preference; no recorded independent source (consumer, docs, or UI contract) states the intended behavior.`,
    );
  }

  const draft = await resolveLaneADraft(params);
  if (draft === 'deferred') {
    const reason = 'Free static baseline check before any paid Lane A authoring.';
    return { ...freezeStatic({ ...params, runId: `${params.runId}_base_gate` }, makeNotApplicableMinimization(selected, reason)),
      paidAuthoringDeferred: true };
  }
  if (!draft) return downgradeToStatic('Lane A additive test could not be authored -> downgraded to static_recheck.');

  assertProvenanceAllowed(params, draft);

  const sufficiency = evaluateLaneAExpectedBehaviorSufficiency(selected, draft);
  if (!sufficiency.sufficient) {
    return downgradeToStatic(
      sufficiency.downgradeReason ??
        `Downgraded to static_recheck: expected behavior source insufficient for ${selected.ruleId}.`,
    );
  }

  const validation = await validateAdditiveRegressionTest({
    repoRoot: params.repoRoot,
    baseCommit: params.analysis.baseCommit,
    stateDir: params.stateDir,
    finding: selected,
    testSource: draft.testSource,
    proposedPrTestPath: draft.proposedPrTestPath,
    processRegistry: params.processRegistry,
  });
  if (!validation.passed) {
    return downgradeToStatic(
      `Lane A additive test failed validation -> downgraded to static_recheck: ${validation.rejectionReason ?? 'validation failed'}`,
    );
  }

  const evidence = freezeAdditiveEvidenceBundle({
    runId: params.runId,
    stateDir: params.stateDir,
    worktreeRootDir: worktreeRoot(params),
    analysis: params.analysis,
    draft,
    validation,
    publishMode: params.config.publishMode,
    githubPublishRepo: params.config.githubPublishRepo,
  });
  params.ledger.saveEvidenceBundle(evidence);
  return {
    evidence,
    analysis: {
      ...params.analysis,
      selectedFinding: { ...selected, additiveTestProvenance: evidence.additiveTestProvenance },
    },
    diagnosisOnly: false,
  };
}

function assertProvenanceAllowed(
  params: EvidencePrepParams,
  author: Pick<AuthoredAdditiveTestDraft, 'authoringMethod'> & {
    readonly templateId?: string | null;
    readonly templateVersion?: string | null;
    readonly authorName?: string | null;
    readonly authoringSessionId?: string | null;
  },
): void {
  validateAdditiveTestProvenancePolicy({
    authoringMethod: author.authoringMethod,
    templateId: author.templateId,
    templateVersion: author.templateVersion,
    authorName: author.authorName,
    authoringSessionId: author.authoringSessionId,
    publishMode: params.config.publishMode,
    githubPublishRepo: params.config.githubPublishRepo,
  });
}

async function resolveLaneADraft(params: EvidencePrepParams): Promise<AuthoredAdditiveTestDraft | 'deferred' | null> {
  const selected = params.analysis.selectedFinding;
  const supplied = params.config.laneAAuthoredTest;
  if (supplied) {
    assertProvenanceAllowed(params, supplied);
    return {
      testSource: supplied.testSource,
      authoringMethod: supplied.authoringMethod,
      templateId: supplied.templateId ?? null,
      templateVersion: supplied.templateVersion ?? null,
      authorName: supplied.authorName ?? null,
      authoringSessionId: supplied.authoringSessionId ?? null,
      authoringCostUsd: supplied.authoringCostUsd ?? 0,
      expectedBehaviorSources: supplied.expectedBehaviorSources,
      expectedBehaviorRationale: supplied.expectedBehaviorRationale,
      independentBehaviorSource: supplied.independentBehaviorSource ?? null,
      commitToPr: supplied.commitToPr,
      prTestOmittedReason: supplied.prTestOmittedReason ?? null,
      proposedPrTestPath: supplied.proposedPrTestPath ?? deriveProposedAdditiveTestPath(selected),
    };
  }
  const templateDraft = generateRuleGenericAdditiveTest(params.repoRoot, selected);
  if (params.repairDriver === 'deterministic_test_patch' || templateDraft) return templateDraft;
  if (params.deferPaidAuthoring) return 'deferred';
  return authorAdditiveTestWithTirion({
    runId: params.runId,
    authorRunId: params.authorRunId,
    repoRoot: params.repoRoot,
    baseCommit: params.analysis.baseCommit,
    stateDir: params.stateDir,
    finding: selected,
    ledger: params.ledger,
    processRegistry: params.processRegistry,
    perSessionCapUsd: params.perAttemptReserveUsd,
    shiftBudgetCapUsd: params.config.shiftBudgetCapUsd,
    tirionProviderProfile: params.tirionProviderProfile,
    tirionModel: params.tirionModel,
    maxModelRequests: params.maxModelRequests,
    timeoutSec: params.attemptTimeoutSec,
    abortSignal: params.config.abortSignal,
  });
}
