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
import {
  makeNotApplicableMinimization,
  minimizeIndependentInput,
} from './input-minimizer.js';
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
import {
  buildRerunStatisticsEvidence,
  freezeFlakyEvidenceBundle,
} from './lane-b-flaky-test.js';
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
  FlakyDiagnosisRecord,
  FrozenEvidenceBundle,
  PipelineConfig,
  PipelineRunSummary,
  PipelineStage,
  PrCandidateRecord,
  RepairOutcome,
  SonarGateResult,
} from './types.js';
import { outcomeWord, publicOutcome } from './crew/honest.js';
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

function formatLaneAAuthoringDetail(laneAProv: NonNullable<FrozenEvidenceBundle['additiveTestProvenance']>): string {
  if (laneAProv.authoringMethod === 'template_generated') {
    return ` (template \`${laneAProv.templateId ?? 'unknown'}@${laneAProv.templateVersion ?? '0.0.0'}\`)`;
  }
  if (laneAProv.authoringMethod === 'tirion_authored') {
    return ` (session \`${laneAProv.authoringSessionId ?? 'unknown'}\`, cost $${laneAProv.authoringCostUsd.toFixed(4)})`;
  }
  if (laneAProv.authoringMethod === 'human_authored' || laneAProv.authoringMethod === 'developer_agent_authored') {
    return laneAProv.authorName ? ` (author: ${laneAProv.authorName})` : '';
  }
  return '';
}

function appendLaneAPrSection(
  lines: string[],
  laneAProv: NonNullable<FrozenEvidenceBundle['additiveTestProvenance']>,
): void {
  lines.push('', '### Lane A — Additive Regression Test Provenance');
  lines.push(`- **Authoring Method:** \`${laneAProv.authoringMethod}\`${formatLaneAAuthoringDetail(laneAProv)}`);
  lines.push(`- **Expected Behavior Sources:** ${laneAProv.expectedBehaviorSources.map((s) => `\`${s}\``).join(', ')}`);
  if (laneAProv.independentBehaviorSource) {
    lines.push(
      `- **Independent Behavior Source:** \`${laneAProv.independentBehaviorSource.kind}\` — \`${laneAProv.independentBehaviorSource.reference}\` (${laneAProv.independentBehaviorSource.statement})`,
    );
  }
  lines.push(`- **Contract Rationale:** ${laneAProv.expectedBehaviorRationale}`);
  if (laneAProv.commitToPr) {
    lines.push(
      `- **Additive Test File (Committed to PR):** \`${laneAProv.proposedPrTestPath}\` (${laneAProv.testLineCount} lines, SHA-256 \`${laneAProv.frozenTestSha256.slice(0, 16)}\`)`,
    );
  } else {
    lines.push(
      `- **Additive Test File (PR Diff):** None committed — ${laneAProv.prTestOmittedReason ?? 'No deterministic additive test exists; timing-based check is retained as frozen controller evidence only.'}`,
    );
    lines.push(
      `- **Frozen Controller Evidence SHA-256:** \`${laneAProv.frozenTestSha256.slice(0, 16)}\` (${laneAProv.testLineCount} lines, controller-only)`,
    );
  }
  lines.push(
    `- **Pre-Freeze Validation:** negative control=${laneAProv.validation.negativeControlPassed}, base failure kind=\`${laneAProv.validation.baseDefectFailureKind}\`, V8 flagged-line hits=${laneAProv.validation.coverageLineHits ?? 0}, source-text read detected=${laneAProv.validation.sourceTextReadDetected}`,
  );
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

  const rerunStats = params.replay.rerunStatistics ?? params.evidence.rerunStatistics;
  const laneAProv =
    params.replay.additiveTestProvenance ??
    params.evidence.additiveTestProvenance ??
    f.additiveTestProvenance;
  const isFixtureRepair = params.repair.attempts.some(
    (a) => a.usage?.provider === 'deterministic_test_patch',
  );

  let verificationLine: string;
  if (evidenceKind === 'behavioral_replay') {
    verificationLine = `- **Differential Replay Verdict:** \`${params.replay.differentialVerdict}\` (base reproduced defect: ${!params.replay.base.independentEvidencePassed}, head fixed: ${params.replay.head.independentEvidencePassed}, public protected tests: ${outcomeWord(publicOutcome(params.replay.head))}${publicOutcome(params.replay.head) === 'not_run' ? ' (not run, so they are not evidence of a pass)' : ''})`;
  } else if (evidenceKind === 'rerun_statistics' && rerunStats) {
    const basePct = (rerunStats.baseFlakeRate * 100).toFixed(1);
    const candPct =
      rerunStats.candidateFlakeRate === null
        ? 'n/a'
        : `${(rerunStats.candidateFlakeRate * 100).toFixed(1)}%`;
    const ubPct =
      rerunStats.zeroFailureUpperBound95 === null
        ? 'n/a'
        : `${(rerunStats.zeroFailureUpperBound95 * 100).toFixed(1)}%`;
    verificationLine = `- **Rerun Statistics Verdict:** base flake rate ${rerunStats.baseFailures}/${rerunStats.baseRuns} (${basePct}%) vs candidate ${rerunStats.candidateFailures}/${rerunStats.candidateRuns} (${candPct}); 95% upper bound <= ${ubPct}; p-value under base rate = ${rerunStats.pValueUnderBaseRate ?? 'n/a'}; public tests ${outcomeWord(publicOutcome(params.replay.head))}`;
  } else {
    verificationLine = `- **Verification Result:** static re-check: ${params.replay.differentialVerdict === 'fixed' && params.replay.head.independentEvidencePassed ? 'flagged construct removed' : `verdict ${params.replay.differentialVerdict}`}; public tests ${outcomeWord(publicOutcome(params.replay.head))}; Sonar gate ${params.sonar.status === 'passed' ? 'OK' : params.sonar.status}`;
  }

  const lines: string[] = [
    `## Nightwatch Replay Candidate (${params.prState.toUpperCase()})`,
    ``,
    ...(isFixtureRepair
      ? [
          `> **FIXTURE REPAIR (ZERO-SPEND SMOKE TEST ONLY):** This repair was applied by the deterministic local smoke fixture (\`deterministic_test_patch\`), NOT a live Tirion LLM session. Do not count this as a real repair.`,
          ``,
        ]
      : []),
    `- **Run ID:** \`${params.runId}\``,
    `- **Evidence Kind:** \`${evidenceKind}\``,
    ...(f.workLane ? [`- **Work Lane:** \`${f.workLane}\``] : []),
    `- **Finding:** \`${f.findingId}\` — ${f.title}`,
    `- **File / Symbol:** \`${f.file}:${f.line}\` (\`${f.symbol}\`)`,
    `- **Commits:** \`${params.analysis.baseCommit.slice(0, 12)}\` -> \`${(params.repair.headCommit ?? '').slice(0, 12)}\``,
    `- **Frozen Evidence SHA-256:** \`${params.evidence.evidenceSha256}\``,
    verificationLine,
    `- **Protected Tests Preserved:** ${params.replay.protectedTestsAudit.passed} (+${params.replay.protectedTestsAudit.additiveTestFiles.length} additive)`,
    `- **Diff Policy:** production <= 150 lines; additive regression test lines counted separately (<= 300 lines)`,
    `- **Sonar PR Candidate Gate:** \`${params.sonar.status}\`${params.sonar.commitBound && params.sonar.analyzedCommitSha ? ` (SHA-bound to \`${params.sonar.analyzedCommitSha.slice(0, 12)}\`)` : ''} — ${params.sonar.reason}`,
  ];
  if (laneAProv) {
    appendLaneAPrSection(lines, laneAProv);
  } else if (f.workLane === 'lane_a_additive_test') {
    lines.push('', '### Lane A — Additive Test Status');
    lines.push(
      '- **Additive Test File (PR Diff):** None committed — no deterministic additive test passed independent validation; shipped with static re-check verification only.',
    );
  }
  if (rerunStats) {
    lines.push('', '### Lane B — Flaky Test Rerun Statistics & Diagnosis');
    lines.push(`- **Suite:** \`${rerunStats.suiteFile}\``);
    lines.push(`- **Statistical Rule:** \`${rerunStats.statisticalRule.ruleName}\` (${rerunStats.statisticalRule.description})`);
    lines.push(`- **Base Rerun Rate (TZ=UTC):** ${rerunStats.baseFailures}/${rerunStats.baseRuns} (${(rerunStats.baseFlakeRate * 100).toFixed(1)}%, 95% Wilson CI [${(rerunStats.baseWilsonCi95[0] * 100).toFixed(1)}%, ${(rerunStats.baseWilsonCi95[1] * 100).toFixed(1)}%])`);
    lines.push(`- **Candidate Rerun Rate (TZ=UTC):** ${rerunStats.candidateFailures}/${rerunStats.candidateRuns} (${rerunStats.candidateFlakeRate === null ? 'n/a' : `${(rerunStats.candidateFlakeRate * 100).toFixed(1)}%`})`);
    if (rerunStats.zeroFailureUpperBound95 !== null) {
      lines.push(`- **95% Upper Bound on Remaining Flake Rate:** <= ${(rerunStats.zeroFailureUpperBound95 * 100).toFixed(1)}% (p-value under base rate: ${rerunStats.pValueUnderBaseRate ?? 'n/a'})`);
    }
    lines.push(`- **Root Cause Location:** \`${rerunStats.diagnosis.rootCauseLocation}\``);
    lines.push(`- **Diagnosis Summary:** ${rerunStats.diagnosis.summary}`);
  }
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
  if (
    config.repairDriver === 'deterministic_test_patch' &&
    process.env.VITEST !== 'true' &&
    config.allowFixtureSmokeMode !== true
  ) {
    throw new Error('Fixture repairs are available only in the test suite or explicit --allow-fixture-smoke mode');
  }
  if (config.runId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(config.runId)) {
    throw new Error('Invalid run identifier');
  }
  if (config.laneAAuthoredTest) {
    validateAdditiveTestProvenancePolicy({
      authoringMethod: config.laneAAuthoredTest.authoringMethod,
      templateId: config.laneAAuthoredTest.templateId,
      templateVersion: config.laneAAuthoredTest.templateVersion,
      authorName: config.laneAAuthoredTest.authorName,
      authoringSessionId: config.laneAAuthoredTest.authoringSessionId,
      publishMode: config.publishMode,
      githubPublishRepo: config.githubPublishRepo,
    });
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

export async function prepareStageTwoEvidence(params: {
  readonly runId: string;
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly analysis: AnalysisResult;
  readonly config: PipelineConfig;
  readonly repairDriver: 'tirion' | 'deterministic_test_patch';
  readonly perAttemptReserveUsd: number;
  readonly tirionProviderProfile: string;
  readonly tirionModel: string;
  readonly maxModelRequests: number;
  readonly attemptTimeoutSec: number;
  readonly ledger: NightwatchLedgerStore;
  readonly processRegistry: ProcessTreeRegistry;
}): Promise<{ readonly evidence: FrozenEvidenceBundle; readonly analysis: AnalysisResult; readonly diagnosisOnly: boolean }> {
  const worktreeRootDir = path.resolve(params.stateDir, 'worktrees');
  const selected = params.analysis.selectedFinding;

  if (selected.workLane === 'lane_b_flaky_test' && selected.flakyDetection && selected.flakyDiagnosis) {
    const evidence = freezeFlakyEvidenceBundle({
      runId: params.runId,
      stateDir: params.stateDir,
      worktreeRootDir,
      analysis: params.analysis,
      detection: selected.flakyDetection,
      diagnosis: selected.flakyDiagnosis,
      candidateRuns: params.config.laneBCandidateReruns,
    });
    params.ledger.saveEvidenceBundle(evidence);

    const diagRecord: FlakyDiagnosisRecord = {
      diagnosisId: `diag_${crypto.randomBytes(6).toString('hex')}`,
      runId: params.runId,
      suiteFile: selected.flakyDetection.suiteFile,
      baseCommit: params.analysis.baseCommit,
      classification: selected.flakyDetection.classification,
      rootCauseLocation: selected.flakyDiagnosis.rootCauseLocation,
      repairEligible: selected.flakyDiagnosis.repairEligible,
      diagnosisOnly: !selected.flakyDiagnosis.repairEligible,
      evidenceKind: 'rerun_statistics',
      rerunStatistics:
        evidence.rerunStatistics ??
        buildRerunStatisticsEvidence({
          detection: selected.flakyDetection,
          diagnosis: selected.flakyDiagnosis,
          candidateRuns: 0,
          candidateFailures: 0,
          diagnosisOnly: !selected.flakyDiagnosis.repairEligible,
        }),
      diagnosisMarkdownPath: path.join(evidence.evidenceDir, 'diagnosis.md'),
      createdAt: new Date().toISOString(),
    };
    params.ledger.saveFlakyDiagnosis(diagRecord);
    return {
      evidence,
      analysis: params.analysis,
      diagnosisOnly: !selected.flakyDiagnosis.repairEligible,
    };
  }

  if (selected.workLane === 'lane_a_additive_test') {
    const downgradeToStatic = (reason: string) => {
      const naMin = makeNotApplicableMinimization(selected, reason);
      const evidence = freezeIndependentEvidence({
        runId: params.runId,
        stateDir: params.stateDir,
        worktreeRootDir,
        analysis: params.analysis,
        minimization: naMin,
      });
      params.ledger.saveEvidenceBundle(evidence);
      return { evidence, analysis: params.analysis, diagnosisOnly: false };
    };

    // Fail-closed: ordering/formatting preference rules (e.g. S2871) require a recorded
    // independent consumer/doc source before qualifying as behavioral_replay.
    if (
      requiresIndependentBehaviorSource(selected.ruleId) &&
      !params.config.laneAAuthoredTest?.independentBehaviorSource
    ) {
      return downgradeToStatic(
        `Downgraded to static_recheck: ${selected.ruleId} flags an ordering/formatting preference; no recorded independent source (consumer, docs, or UI contract) states the intended behavior.`,
      );
    }

    const draft = await resolveLaneADraft(params);
    if (!draft) {
      return downgradeToStatic(
        'Lane A additive test could not be authored -> downgraded to static_recheck.',
      );
    }

    validateAdditiveTestProvenancePolicy({
      authoringMethod: draft.authoringMethod,
      templateId: draft.templateId,
      templateVersion: draft.templateVersion,
      authorName: draft.authorName,
      authoringSessionId: draft.authoringSessionId,
      publishMode: params.config.publishMode,
      githubPublishRepo: params.config.githubPublishRepo,
    });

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
    if (validation.passed) {
      const evidence = freezeAdditiveEvidenceBundle({
        runId: params.runId,
        stateDir: params.stateDir,
        worktreeRootDir,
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
          selectedFinding: {
            ...selected,
            additiveTestProvenance: evidence.additiveTestProvenance,
          },
        },
        diagnosisOnly: false,
      };
    }

    return downgradeToStatic(
      `Lane A additive test failed validation -> downgraded to static_recheck: ${validation.rejectionReason ?? 'validation failed'}`,
    );
  }

  const minimization = await minimizeIndependentInput({
    repoRoot: params.repoRoot,
    finding: selected,
    processRegistry: params.processRegistry,
  });
  const evidence = freezeIndependentEvidence({
    runId: params.runId,
    stateDir: params.stateDir,
    worktreeRootDir,
    analysis: params.analysis,
    minimization,
  });
  params.ledger.saveEvidenceBundle(evidence);
  return { evidence, analysis: params.analysis, diagnosisOnly: false };
}

async function resolveLaneADraft(params: {
  readonly runId: string;
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly analysis: AnalysisResult;
  readonly config: PipelineConfig;
  readonly repairDriver: 'tirion' | 'deterministic_test_patch';
  readonly perAttemptReserveUsd: number;
  readonly tirionProviderProfile: string;
  readonly tirionModel: string;
  readonly maxModelRequests: number;
  readonly attemptTimeoutSec: number;
  readonly ledger: NightwatchLedgerStore;
  readonly processRegistry: ProcessTreeRegistry;
}): Promise<AuthoredAdditiveTestDraft | null> {
  const selected = params.analysis.selectedFinding;
  if (params.config.laneAAuthoredTest) {
    validateAdditiveTestProvenancePolicy({
      authoringMethod: params.config.laneAAuthoredTest.authoringMethod,
      templateId: params.config.laneAAuthoredTest.templateId,
      templateVersion: params.config.laneAAuthoredTest.templateVersion,
      authorName: params.config.laneAAuthoredTest.authorName,
      authoringSessionId: params.config.laneAAuthoredTest.authoringSessionId,
      publishMode: params.config.publishMode,
      githubPublishRepo: params.config.githubPublishRepo,
    });
    return {
      testSource: params.config.laneAAuthoredTest.testSource,
      authoringMethod: params.config.laneAAuthoredTest.authoringMethod,
      templateId: params.config.laneAAuthoredTest.templateId ?? null,
      templateVersion: params.config.laneAAuthoredTest.templateVersion ?? null,
      authorName: params.config.laneAAuthoredTest.authorName ?? null,
      authoringSessionId: params.config.laneAAuthoredTest.authoringSessionId ?? null,
      authoringCostUsd: params.config.laneAAuthoredTest.authoringCostUsd ?? 0,
      expectedBehaviorSources: params.config.laneAAuthoredTest.expectedBehaviorSources,
      expectedBehaviorRationale: params.config.laneAAuthoredTest.expectedBehaviorRationale,
      independentBehaviorSource: params.config.laneAAuthoredTest.independentBehaviorSource ?? null,
      commitToPr: params.config.laneAAuthoredTest.commitToPr,
      prTestOmittedReason: params.config.laneAAuthoredTest.prTestOmittedReason ?? null,
      proposedPrTestPath:
        params.config.laneAAuthoredTest.proposedPrTestPath ?? deriveProposedAdditiveTestPath(selected),
    };
  }
  const templateDraft = generateRuleGenericAdditiveTest(params.repoRoot, selected);
  if (params.repairDriver === 'deterministic_test_patch' || templateDraft) {
    return templateDraft;
  }
  return authorAdditiveTestWithTirion({
    runId: params.runId,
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
      if (
        baseAnalysis.liveV8Coverage ||
        baseAnalysis.selectedFinding.workLane === 'lane_a_additive_test' ||
        baseAnalysis.selectedFinding.workLane === 'lane_b_flaky_test'
      ) {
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

    // STAGE 2: Minimize / Author & Validate (Lane A/B) & Freeze independent evidence strictly OUTSIDE editable worktree
    let evidence: FrozenEvidenceBundle;
    if (state.stagePayloads.evidence_frozen) {
      evidence = state.stagePayloads.evidence_frozen as unknown as FrozenEvidenceBundle;
    } else {
      await maybeDelay('evidence_frozen');
      const prepared = await prepareStageTwoEvidence({
        runId,
        repoRoot,
        stateDir,
        analysis,
        config,
        repairDriver,
        perAttemptReserveUsd,
        tirionProviderProfile,
        tirionModel,
        maxModelRequests,
        attemptTimeoutSec,
        ledger,
        processRegistry,
      });
      evidence = prepared.evidence;
      analysis = prepared.analysis;

      if (prepared.diagnosisOnly) {
        await checkpointAndCheckStop('evidence_frozen', asJson(evidence));
        await omega.markSucceeded(omegaRunId, {
          runId,
          workLane: 'lane_b_flaky_test',
          evidenceKind: 'rerun_statistics',
          diagnosisOnly: true,
          prCreated: false,
          suiteFile: analysis.selectedFinding.flakyDetection?.suiteFile ?? analysis.selectedFinding.file,
          rootCauseLocation: analysis.selectedFinding.flakyDiagnosis?.rootCauseLocation ?? 'existing_test_file',
        });
        return {
          runId,
          omegaRunId,
          status: 'succeeded',
          resumedFromStage,
          completedStages: state.completedStages,
          analysis,
          evidence,
        };
      }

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
