/**
 * Runs the real tools once, end to end, for one finding: analyse, freeze evidence, repair, replay, stage a local
 * PR candidate, issue the receipt and render the 9AM report. Local only: nothing here can write to GitHub.
 * The crew's own wiring is covered by the `crew-*` tests; this keeps tool tests on real state directories.
 */
import path from 'node:path';
import {
  NightwatchLedgerStore,
  OmegaCheckpointEngine,
  ProcessTreeRegistry,
  analyzeUmamiRepository,
  buildPrBodyMarkdown,
  ensureLocalMirror,
  evaluateSonarPrCandidateGate,
  executeBoundedRepair,
  issueCommitBoundReceipt,
  prepareCleanLocalWorktree,
  prepareStageTwoEvidence,
  runDifferentialReplay,
  runIndependentEvidenceCheck,
  scoutSonarRepository,
  sha256String,
  writeNineAmReportArtifacts,
  type AnalysisResult,
  type EvidencePrepConfig,
} from '../src/index.js';
import { claimRun, succeedRun } from './fixtures/omega-run.mjs';

export interface ToolChainInput extends EvidencePrepConfig {
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly runId: string;
  /** Skips analysis. Otherwise Sonar when a project key is given, else the local Umami analyzer. */
  readonly analysis?: AnalysisResult;
  readonly sonarProjectKey?: string;
  readonly sonarBranch?: string;
  readonly fetchImpl?: typeof fetch;
  readonly repairDriver?: 'tirion' | 'deterministic_test_patch';
}

async function analyse(input: ToolChainInput): Promise<AnalysisResult> {
  if (input.analysis) return input.analysis;
  if (!input.sonarProjectKey) return analyzeUmamiRepository(input.repoRoot);
  return scoutSonarRepository({
    repoRoot: input.repoRoot,
    projectKey: input.sonarProjectKey,
    branch: input.sonarBranch,
    fetchImpl: input.fetchImpl,
  });
}

export async function runToolChain(input: ToolChainInput) {
  const { repoRoot, stateDir, runId } = input;
  const repairDriver = input.repairDriver ?? 'deterministic_test_patch';
  const session = {
    tirionProviderProfile: 'claude_code',
    tirionModel: 'claude-haiku-4-5-20251001',
    maxModelRequests: 12,
    attemptTimeoutSec: 120,
    perAttemptReserveUsd: 0.35,
  };
  const found = await analyse(input);
  const registry = new ProcessTreeRegistry();
  const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
  const omega = await OmegaCheckpointEngine.open(stateDir);
  try {
    const { record } = await omega.ensureRun(runId, repoRoot, { stateDir });
    await claimRun(omega, record.id, 'tool-chain');
    const { evidence, analysis, diagnosisOnly } = await prepareStageTwoEvidence({
      ...session, runId, repoRoot, stateDir, analysis: found, config: input, repairDriver, ledger, processRegistry: registry,
    });
    if (diagnosisOnly) {
      await succeedRun(omega, record.id, { runId });
      return { analysis, evidence };
    }
    const worktree = prepareCleanLocalWorktree({
      repoRoot, stateDir, runId, baseCommit: analysis.baseCommit, resetIfExists: true,
    });
    const repair = await executeBoundedRepair({
      ...session, runId, worktreeDir: worktree.worktreeDir, branchName: worktree.branchName,
      baseCommit: analysis.baseCommit, stateDir, analysis, evidence, ledger, processRegistry: registry,
      maxBudgetUsd: 1, maxAttempts: 2, repairDriver,
      quickVerify: (worktreeDir) => runIndependentEvidenceCheck({ worktreeDir, evidence, processRegistry: registry }),
    });
    if (!repair.succeeded) throw new Error(repair.attempts.at(-1)?.errorSummary ?? 'repair failed');
    const selected = analysis.selectedFinding;
    const mirrorDir = ensureLocalMirror(repoRoot, stateDir);
    const replay = await runDifferentialReplay({
      runId, mirrorDir, repoRoot, stateDir, baseCommit: analysis.baseCommit, headCommit: repair.headCommit!,
      evidence, protectedTestsAudit: repair.protectedTestsAudit,
      publicTestFiles: [...new Set([
        ...(selected.targetTestFile ? [selected.targetTestFile] : []),
        ...analysis.publicTestCoverage.map((c) => c.testFile),
      ])],
      processRegistry: registry,
    });
    ledger.recordReplay(replay);
    // No Sonar project or PR here, so the gate is `unavailable` and the candidate stays a draft.
    const sonar = await evaluateSonarPrCandidateGate({ expectedHeadCommit: repair.headCommit! });
    const bodyMarkdown = buildPrBodyMarkdown({ runId, analysis, evidence, repair, replay, sonar, prState: 'draft' });
    const prCandidate = ledger.stagePrCandidateIdempotent({
      idempotencyKey: sha256String(`${repoRoot}|${selected.fingerprint}|${analysis.baseCommit}`),
      runId, findingId: selected.findingId, baseCommit: analysis.baseCommit, headCommit: repair.headCommit!,
      branchName: repair.branchName, prState: 'draft', sonarStatus: sonar.status,
      title: `[Nightwatch] fix: ${selected.ruleId} in ${selected.symbol}`, bodyMarkdown, publishMode: 'local_staged',
    });
    const spend = ledger.getSpendSummary(runId);
    const receipt = await issueCommitBoundReceipt({
      runId, omegaRunId: record.id, omegaEngine: omega, analysis, evidence, repair, replay, sonar, prCandidate,
      spendSummary: {
        maxBudgetUsd: 1,
        totalReservedUsd: spend.totalReservedUsd,
        totalSettledUsd: spend.totalSettledUsd,
        attemptsUsed: spend.attemptsUsed,
        maxAttempts: 2,
      },
    });
    ledger.saveReceipt(receipt);
    await succeedRun(omega, record.id, { runId });
    const { htmlPath } = writeNineAmReportArtifacts(stateDir, {
      runId, omegaRunId: record.id, generatedAt: new Date().toISOString(), stateDir, analysis, evidence, repair,
      replay, replayHistory: ledger.listReplays(runId), sonar, prCandidate, receipt,
      omegaCheckpoints: (await omega.findByNightwatchRunId(runId))!.checkpoints,
    });
    return { analysis, evidence, repair, replay, sonar, prCandidate, receipt, reportHtmlPath: htmlPath };
  } finally {
    await registry.terminateAll('tool-chain');
    ledger.close();
    omega.close();
  }
}
