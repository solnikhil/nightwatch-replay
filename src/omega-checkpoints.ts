import fs from 'node:fs';
import { outcomeWord, receiptPublicOutcome } from './crew/honest.js';
import path from 'node:path';
import {
  SqliteDurableRunStore,
  SqliteOmegaProofReceiptStore,
  createOmegaEvidenceProofReceipt,
  validateOmegaProofReceipt,
  type DurableRunRecord,
  type JsonObject,
  type OmegaProofReceiptRecord,
} from '@future-agi/omega-core';
import {
  PIPELINE_STAGE_ORDER,
  VERIFIER_VERSION,
  type CommitBoundReceipt,
  type PipelineStage,
} from './types.js';

export interface StageCheckpointData {
  readonly stage: PipelineStage;
  readonly payload: JsonObject;
  readonly checkpointId: string;
  readonly createdAt: string;
}

export interface OmegaRunState {
  readonly omegaRunId: string;
  readonly nightwatchRunId: string;
  readonly record: DurableRunRecord;
  readonly completedStages: readonly PipelineStage[];
  readonly stagePayloads: Readonly<Partial<Record<PipelineStage, JsonObject>>>;
  readonly lastCompletedStage: PipelineStage | null;
  readonly nextStage: PipelineStage | null;
}

function parseStageFromReason(reason: string): PipelineStage | null {
  if (!reason.startsWith('stage:')) return null;
  const candidate = reason.slice('stage:'.length) as PipelineStage;
  return PIPELINE_STAGE_ORDER.includes(candidate) ? candidate : null;
}

/**
 * Authoritative Omega checkpoint engine backed by `@future-agi/omega-core`'s
 * `SqliteDurableRunStore` and `SqliteOmegaProofReceiptStore`.
 */
export class OmegaCheckpointEngine {
  private readonly runStore: SqliteDurableRunStore;
  private readonly proofStore: SqliteOmegaProofReceiptStore;
  readonly omegaDbPath: string;
  readonly proofDbPath: string;

  private constructor(
    runStore: SqliteDurableRunStore,
    proofStore: SqliteOmegaProofReceiptStore,
    omegaDbPath: string,
    proofDbPath: string,
  ) {
    this.runStore = runStore;
    this.proofStore = proofStore;
    this.omegaDbPath = omegaDbPath;
    this.proofDbPath = proofDbPath;
  }

  static async open(stateDir: string): Promise<OmegaCheckpointEngine> {
    const resolvedDir = path.resolve(stateDir);
    fs.mkdirSync(resolvedDir, { recursive: true });
    const omegaDbPath = path.join(resolvedDir, 'omega-durable-runs.sqlite');
    const proofDbPath = path.join(resolvedDir, 'omega-proof-receipts.sqlite');
    const runStore = await SqliteDurableRunStore.open(omegaDbPath, { timeoutMs: 5000 });
    try {
      const proofStore = await SqliteOmegaProofReceiptStore.open(proofDbPath, { timeoutMs: 5000 });
      return new OmegaCheckpointEngine(runStore, proofStore, omegaDbPath, proofDbPath);
    } catch (error) {
      runStore.close();
      throw error;
    }
  }

  /**
   * Finds an existing Omega DurableRunRecord by Nightwatch `runId` or creates one atomically
   * via `SqliteDurableRunStore.createIfAbsent`.
   */
  async ensureRun(
    nightwatchRunId: string,
    repoRoot: string,
    metadata: JsonObject = {},
  ): Promise<{ record: DurableRunRecord; created: boolean }> {
    const existing = await this.findByNightwatchRunId(nightwatchRunId);
    if (existing) {
      return { record: existing, created: false };
    }

    const created = await this.runStore.createIfAbsent(
      {
        agent: {
          id: 'nightwatch-replay-controller',
          name: 'Nightwatch Replay Controller',
          model: 'tirion:claude-haiku-4-5-20251001',
          instructions:
            'Autonomous overnight static-finding analyzer, bounded Tirion repair controller, and differential replay verifier.',
        },
        input: {
          input: `Nightwatch Replay run ${nightwatchRunId} on ${repoRoot}`,
          metadata: {
            nightwatchRunId,
            repoRoot,
            verifierVersion: VERIFIER_VERSION,
          },
        },
        status: 'queued',
        metadata: {
          nightwatchRunId,
          repoRoot,
          verifierVersion: VERIFIER_VERSION,
          ...metadata,
        },
      },
      (records) =>
        records.some((r) => r.metadata?.nightwatchRunId === nightwatchRunId),
    );

    if (created) {
      return { record: created, created: true };
    }

    const raced = await this.findByNightwatchRunId(nightwatchRunId);
    if (!raced) {
      throw new Error(`Omega SqliteDurableRunStore failed to resolve run ${nightwatchRunId}`);
    }
    return { record: raced, created: false };
  }

  async completeVerification(omegaRunId: string, receiptId: string): Promise<void> {
    const checkpoint = await this.runStore.checkpoint(omegaRunId, {
      status: 'succeeded',
      reason: `receipt_issued:${receiptId}`,
      metadata: { receiptId },
    });
    // Omega's checkpoint API appends history without updating the run's status.
    await this.runStore.update(omegaRunId, { status: 'succeeded', endedAt: checkpoint.updatedAt });
  }

  async findByNightwatchRunId(nightwatchRunId: string): Promise<DurableRunRecord | undefined> {
    const all = await this.runStore.list();
    return all.find((r) => r.metadata?.nightwatchRunId === nightwatchRunId);
  }

  async listRuns(): Promise<DurableRunRecord[]> {
    return this.runStore.list();
  }

  /**
   * Reconstructs pipeline state from Omega's stored checkpoints, including those of older single-loop runs.
   */
  extractState(record: DurableRunRecord): OmegaRunState {
    const stagePayloads: Partial<Record<PipelineStage, JsonObject>> = {};
    const completedSet = new Set<PipelineStage>();

    for (const cp of record.checkpoints) {
      const stage = parseStageFromReason(cp.reason);
      if (stage) {
        completedSet.add(stage);
        const payload = cp.metadata?.payload;
        if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
          stagePayloads[stage] = payload as JsonObject;
        }
      }
    }

    const completedStages = PIPELINE_STAGE_ORDER.filter((s) => completedSet.has(s));
    const lastCompletedStage =
      completedStages.length > 0 ? completedStages[completedStages.length - 1] : null;
    const nextStage =
      PIPELINE_STAGE_ORDER.find((s) => !completedSet.has(s)) ?? null;

    return {
      omegaRunId: record.id,
      nightwatchRunId: String(record.metadata?.nightwatchRunId ?? record.id),
      record,
      completedStages,
      stagePayloads,
      lastCompletedStage,
      nextStage,
    };
  }

  /**
   * Records a validated Omega Evidence Proof Receipt in `SqliteOmegaProofReceiptStore`
   * bound to the Nightwatch commit-bound receipt.
   */
  async recordOmegaProofReceipt(
    receipt: Omit<CommitBoundReceipt, 'omegaProofReceiptId' | 'receiptDigest'>,
  ): Promise<OmegaProofReceiptRecord> {
    const isBehavioral = (receipt.evidenceKind ?? 'behavioral_replay') === 'behavioral_replay';
    const verificationCheck = isBehavioral
      ? {
          id: 'differential-replay',
          status: (
            receipt.differentialVerdict === 'fixed' &&
            receipt.baseReproducedDefect &&
            receipt.headFixedDefect
              ? 'passed'
              : 'failed'
          ) as 'passed' | 'failed',
          assertions: [
            `Evidence kind: behavioral_replay`,
            `Base commit ${receipt.baseCommit.slice(0, 12)} reproduced defect: ${receipt.baseReproducedDefect}`,
            `Head commit ${receipt.headCommit.slice(0, 12)} resolved defect: ${receipt.headFixedDefect}`,
            `Head public protected tests: ${outcomeWord(receiptPublicOutcome(receipt))}`,
          ],
          summary: `Behavioral differential replay verdict: ${receipt.differentialVerdict}`,
        }
      : {
          id: 'static-recheck',
          status: (
            receipt.differentialVerdict === 'fixed' &&
            receipt.headFixedDefect &&
            receiptPublicOutcome(receipt) !== 'fail'
              ? 'passed'
              : 'failed'
          ) as 'passed' | 'failed',
          assertions: [
            `Evidence kind: static_recheck`,
            `Head commit ${receipt.headCommit.slice(0, 12)} removed flagged construct: ${receipt.headFixedDefect}`,
            `Head public protected tests: ${outcomeWord(receiptPublicOutcome(receipt))}`,
          ],
          summary: `static re-check: flagged construct ${receipt.headFixedDefect ? 'removed' : 'still present'}; public tests ${outcomeWord(receiptPublicOutcome(receipt))}`,
        };

    const omegaReceipt = createOmegaEvidenceProofReceipt({
      surface: 'nightwatch-replay-verification',
      subject: {
        kind: 'commit-repair',
        id: `${receipt.findingId}@${receipt.headCommit.slice(0, 12)}`,
        ref: receipt.headCommit,
        metadata: {
          baseCommit: receipt.baseCommit,
          headCommit: receipt.headCommit,
          verifierVersion: receipt.verifierVersion,
          evidenceKind: receipt.evidenceKind ?? 'behavioral_replay',
          runId: receipt.runId,
        },
      },
      checks: [
        verificationCheck,
        {
          id: 'protected-tests-integrity',
          status: receipt.protectedTestsPreserved ? 'passed' : 'failed',
          assertions: [
            `Pre-existing tests preserved without mutation: ${receipt.protectedTestsPreserved}`,
            `Additive tests introduced: ${receipt.additiveTestFiles.length}`,
          ],
          summary: receipt.protectedTestsPreserved
            ? 'All pre-existing tests untouched; additive tests allowed.'
            : 'Pre-existing test file tampering detected.',
        },
        {
          id: 'sonar-pr-candidate-gate',
          status:
            receipt.sonarGate.status === 'passed'
              ? 'passed'
              // A missing gate verdict warns on the repair proof; it does not make the PR ready.
              : receipt.sonarGate.status === 'unavailable' || receipt.sonarGate.status === 'not_checked'
                ? 'warning'
                : 'failed',
          assertions: [
            `Sonar status: ${receipt.sonarGate.status}`,
            `PR candidate state: ${receipt.prState}`,
          ],
          summary: receipt.sonarGate.reason,
        },
      ],
      evidenceRefs: {
        frozenEvidence: [receipt.evidenceBundleId, receipt.evidenceSha256],
        commits: [receipt.baseCommit, receipt.headCommit],
      },
      metrics: {
        attemptsUsed: receipt.spendSummary.attemptsUsed,
        totalSettledUsd: receipt.spendSummary.totalSettledUsd,
        maxBudgetUsd: receipt.spendSummary.maxBudgetUsd,
      },
      metadata: {
        verifierVersion: receipt.verifierVersion,
        findingFingerprint: receipt.findingFingerprint,
        patchSha256: receipt.patchSha256,
        prIdempotencyKey: receipt.prIdempotencyKey,
      },
    });

    const validation = validateOmegaProofReceipt(omegaReceipt);
    if (!validation.ok) {
      throw new Error(
        `Omega proof receipt validation failed: ${validation.issues.map((i) => i.message).join('; ')}`,
      );
    }

    return this.proofStore.save({
      receipt: omegaReceipt,
      source: 'nightwatch-replay',
      tags: ['nightwatch-replay', receipt.findingId, `pr:${receipt.prState}`],
      metadata: {
        runId: receipt.runId,
        baseCommit: receipt.baseCommit,
        headCommit: receipt.headCommit,
      },
    });
  }

  async getOmegaProofReceipt(id: string): Promise<OmegaProofReceiptRecord | undefined> {
    return this.proofStore.get(id);
  }

  close(): void {
    this.runStore.close();
    this.proofStore.close();
  }
}
