/**
 * Real Fixer tools: freeze the evidence, run one bounded repair session in its own worktree, and find the commit a
 * killed session already made.
 */
import fs from 'node:fs';
import path from 'node:path';
import { prepareStageTwoEvidence } from '../../evidence-prep.js';
import { executeBoundedRepair } from '../../tirion-runner.js';
import type { RepairOutcome } from '../../types.js';
import { runIndependentEvidenceCheck } from '../../verifier.js';
import { prepareCleanLocalWorktree } from '../../worktree-manager.js';
import { limitFrom } from '../limits.js';
import type { FixerTools, FixCheckInput, FixCheck } from '../roles/fixer.js';
import { checkBase } from './base-check.js';
import {
  abortable,
  analysisOf,
  attemptRunId,
  git,
  type CrewToolsConfig,
  type Prepared,
  type RepairDriver,
  type ToolState,
} from './shared.js';

export interface FixerDeps {
  readonly prepare?: typeof prepareStageTwoEvidence;
  readonly repair?: typeof executeBoundedRepair;
  readonly baseEvidenceCheck?: typeof runIndependentEvidenceCheck;
}

export interface Intent {
  readonly base: string;
  readonly driver: RepairDriver;
}

export function fixerTools(config: CrewToolsConfig, state: ToolState, deps: FixerDeps = {}): FixerTools {
  const repoRoot = path.resolve(config.repoRoot);
  const { stateDir } = state;

  /** Money an authoring run cost: what was settled, or the whole reservation when it never was. */
  const spent = (runId: string): number =>
    state.ledger
      .getSpendSummary(runId)
      .reservations.reduce((sum, r) => sum + (r.status === 'reserved' ? r.reservedUsd : (r.settledUsd ?? r.reservedUsd)), 0);

  /** Frozen once per job, before any repair worker, so both attempts and the Verifier use the same evidence. */
  async function freeze(input: FixCheckInput, capUsd = 0, deferPaidAuthoring = false): Promise<{ prepared: Prepared; spendUsd: number } | { failed: string }> {
    const stored = state.read<Prepared>('prepared', input.jobId) ??
      (deferPaidAuthoring ? state.read<Prepared>('baseline-draft', input.jobId) : undefined);
    if (stored) return { prepared: stored, spendUsd: 0 };
    // An authoring run cut off by a limit is not an interrupted one: the next try gets its own run id.
    const cutOff = state.read<number>('author-limited', input.jobId) ?? 0;
    const authorRun = `${input.jobId}_lane_a_author${cutOff ? `_${cutOff}` : ''}`;
    if (!deferPaidAuthoring && state.ledger.getSpendSummary(authorRun).attemptsUsed > 0) {
      return { failed: 'additive test authoring was interrupted; not spending on it again' };
    }
    const analysis = analysisOf(input);
    if (analysis.baseCommit !== input.repoBase) return { failed: 'finding was analysed at a different base commit' };
    const prepared = await abortable(input.signal, (processRegistry) =>
      (deps.prepare ?? prepareStageTwoEvidence)({
        runId: input.jobId,
        authorRunId: authorRun,
        deferPaidAuthoring,
        flakyDiagnosisId: typeof input.finding.data?.['flakyDiagnosisId'] === 'string' ? input.finding.data['flakyDiagnosisId'] : undefined,
        repoRoot,
        stateDir,
        analysis,
        config: {
          publishMode: config.publishMode,
          githubPublishRepo: config.githubPublishRepo,
          abortSignal: input.signal,
          laneBCandidateReruns: config.flakyCandidateRuns,
        },
        repairDriver: config.repairDriver,
        // Half the job's cap for authoring a test, so the repair keeps the rest.
        perAttemptReserveUsd: capUsd / 2,
        tirionProviderProfile: config.tirionProviderProfile,
        tirionModel: config.tirionModel,
        maxModelRequests: config.maxModelRequests,
        attemptTimeoutSec: config.attemptTimeoutSec,
        ledger: state.ledger,
        processRegistry,
      }),
    ).catch((error: unknown) => {
      input.signal.throwIfAborted();
      const limit = limitFrom('claude', error instanceof Error ? error.message : String(error), spent(authorRun));
      if (!limit) throw error;
      state.write('author-limited', input.jobId, cutOff + 1);
      throw limit;
    });
    input.signal.throwIfAborted();
    state.write(prepared.paidAuthoringDeferred ? 'baseline-draft' : 'prepared', input.jobId, prepared);
    return { prepared, spendUsd: deferPaidAuthoring ? 0 : spent(authorRun) };
  }

  async function precheck(input: FixCheckInput): Promise<FixCheck | undefined> {
    const frozen = await freeze(input, 0, true);
    if ('failed' in frozen) return frozen;
    const { prepared } = frozen;
    if (prepared.diagnosisOnly) {
      return { failed: `diagnosis only: ${prepared.analysis.selectedFinding.flakyDiagnosis?.summary ?? 'not repairable'}` };
    }
    const reason = await checkBase(input, prepared, repoRoot, state, deps.baseEvidenceCheck);
    if (reason) return reason.startsWith('not_run: ') ? { failed: reason } : { notReproduced: reason };
  }

  return {
    precheck,
    async findCommit(jobId, attempt) {
      const run = attemptRunId(jobId, attempt);
      const intent = state.read<Intent>('intent', run);
      if (!intent || !fs.existsSync(state.mirrorDir)) return null;
      try {
        const ref = `refs/heads/nightwatch/${run}`;
        const tip = git(['--git-dir', state.mirrorDir, 'rev-parse', '--verify', '--quiet', ref]);
        const parent = git(['--git-dir', state.mirrorDir, 'rev-parse', '--verify', '--quiet', `${tip}^`]);
        // The runner commits once, on top of the base, only after its own checks: that commit is the result.
        return parent === intent.base ? { commit: tip, worktree: path.join(stateDir, 'worktrees', run) } : null;
      } catch {
        return null;
      }
    },

    async repair(input) {
      const gate = await precheck(input);
      if (gate) return { ...gate, spendUsd: 0 };
      const frozen = await freeze(input, input.capUsd);
      if ('failed' in frozen) return { failed: frozen.failed, spendUsd: 0 };
      const { prepared, spendUsd: authoringUsd } = frozen;
      // If paid authoring was needed, the final bundle still has to fail on base before repair.
      const reason = await checkBase(input, prepared, repoRoot, state, deps.baseEvidenceCheck);
      if (reason) return { notReproduced: reason, spendUsd: authoringUsd };
      const capUsd = input.capUsd - authoringUsd;
      if (!(capUsd > 0)) return { failed: 'authoring the test used the whole cap', spendUsd: authoringUsd };

      const run = attemptRunId(input.jobId, input.attempt);
      const base = input.repoBase;
      state.write('intent', run, { base, driver: config.repairDriver } satisfies Intent);
      const worktree = prepareCleanLocalWorktree({ repoRoot, stateDir, runId: run, baseCommit: base, resetIfExists: true });

      const before = state.ledger.getSpendSummary(run);
      const known = state.ledger.getRepairAttempts(run).length;
      const selected = prepared.analysis.selectedFinding;
      const analysis = input.rejection
        ? {
            ...prepared.analysis,
            selectedFinding: {
              ...selected,
              rootCause: `${selected.rootCause}\nAn earlier attempt was rejected by independent verification: ${input.rejection}`,
            },
          }
        : prepared.analysis;

      const outcome: RepairOutcome = await abortable(input.signal, (processRegistry) =>
        (deps.repair ?? executeBoundedRepair)({
          runId: run,
          worktreeDir: worktree.worktreeDir,
          branchName: worktree.branchName,
          baseCommit: base,
          stateDir,
          analysis,
          evidence: prepared.evidence,
          ledger: state.ledger,
          processRegistry,
          // One session per call: the crew decides about retries. A dead session's reservation stays counted.
          maxAttempts: before.attemptsUsed + 1,
          maxBudgetUsd: before.totalReservedUsd + capUsd,
          perAttemptReserveUsd: capUsd,
          maxModelRequests: config.maxModelRequests,
          attemptTimeoutSec: config.attemptTimeoutSec,
          tirionProviderProfile: config.tirionProviderProfile,
          tirionModel: config.tirionModel,
          repairDriver: config.repairDriver,
          abortSignal: input.signal,
          quickVerify: async (worktreeDir) => {
            const check = await runIndependentEvidenceCheck({ worktreeDir, evidence: prepared.evidence, processRegistry });
            return { passed: check.passed, output: check.output };
          },
        }),
      );

      const sessions = outcome.attempts.slice(known);
      // Real cost per session; the full cap when a session ran and left no cost behind.
      const unrecorded = sessions.length === 0 && state.ledger.getSpendSummary(run).attemptsUsed > before.attemptsUsed;
      const spendUsd =
        authoringUsd + (unrecorded ? capUsd : sessions.reduce((sum, a) => sum + (a.usage?.estimatedUsd ?? capUsd), 0));
      if (!outcome.succeeded || !outcome.headCommit) {
        const failed = sessions.at(-1)?.errorSummary ?? 'the repair produced no commit';
        const limit = limitFrom('claude', failed, spendUsd);
        if (limit) throw limit;
        return { failed, spendUsd };
      }
      return { commit: outcome.headCommit, worktree: outcome.worktreeDir, spendUsd };
    },
  };
}
