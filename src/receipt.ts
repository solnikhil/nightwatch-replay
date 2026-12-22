import crypto from 'node:crypto';
import { inferLegacyEvidenceKind } from './evidence-freezer.js';
import { sha256String } from './isolation.js';
import { publicOutcome } from './crew/honest.js';
import type { OmegaCheckpointEngine } from './omega-checkpoints.js';
import {
  VERIFIER_VERSION,
  type AnalysisResult,
  type CommitBoundReceipt,
  type DifferentialReplayResult,
  type FrozenEvidenceBundle,
  type PrCandidateRecord,
  type RepairOutcome,
  type SonarGateResult,
} from './types.js';
import { commitExistsInMirror } from './worktree-manager.js';

function canonicalizeReceiptPayload(
  receipt: Omit<CommitBoundReceipt, 'receiptDigest'>,
): string {
  const sortDeep = (val: unknown): unknown => {
    if (Array.isArray(val)) return val.map(sortDeep);
    if (val && typeof val === 'object') {
      const entries = Object.entries(val as Record<string, unknown>).sort(([a], [b]) =>
        a.localeCompare(b),
      );
      return Object.fromEntries(entries.map(([k, v]) => [k, sortDeep(v)]));
    }
    return val;
  };
  return JSON.stringify(sortDeep(receipt));
}

export function computeReceiptDigest(
  receipt: Omit<CommitBoundReceipt, 'receiptDigest'>,
): string {
  return sha256String(canonicalizeReceiptPayload(receipt));
}

export async function issueCommitBoundReceipt(params: {
  readonly runId: string;
  readonly omegaRunId: string;
  readonly omegaEngine: OmegaCheckpointEngine;
  readonly analysis: AnalysisResult;
  readonly evidence: FrozenEvidenceBundle;
  readonly repair: RepairOutcome;
  readonly replay: DifferentialReplayResult;
  readonly sonar: SonarGateResult;
  readonly prCandidate: PrCandidateRecord;
  readonly spendSummary: {
    readonly maxBudgetUsd: number;
    readonly totalReservedUsd: number;
    readonly totalSettledUsd: number;
    readonly attemptsUsed: number;
    readonly maxAttempts: number;
  };
}): Promise<CommitBoundReceipt> {
  if (!params.repair.headCommit || !params.repair.patchSha256) {
    throw new Error('Cannot issue commit-bound receipt without a committed headCommit and patchSha256.');
  }

  const receiptId = `rcpt_${crypto.createHash('sha256').update(`${params.runId}:${params.analysis.baseCommit}:${params.repair.headCommit}:${VERIFIER_VERSION}`).digest('hex').slice(0, 16)}`;
  const issuedAt = new Date().toISOString();

  const evidenceKind = inferLegacyEvidenceKind({
    evidenceKind: params.replay.evidenceKind ?? params.evidence.evidenceKind,
    ruleId: params.analysis.selectedFinding.ruleId,
    findingId: params.analysis.selectedFinding.findingId,
    replayOutput: params.replay.base.independentEvidenceOutput,
  });

  const isFixtureRepair = params.repair.attempts.some(
    (a) => a.usage?.provider === 'deterministic_test_patch',
  );
  const workLane =
    params.replay.workLane ??
    params.evidence.workLane ??
    params.analysis.selectedFinding.workLane;
  const additiveTestProvenance =
    params.replay.additiveTestProvenance ??
    params.evidence.additiveTestProvenance ??
    params.analysis.selectedFinding.additiveTestProvenance;
  const rerunStatistics =
    params.replay.rerunStatistics ?? params.evidence.rerunStatistics;

  const unsignedWithoutOmegaProof: Omit<CommitBoundReceipt, 'omegaProofReceiptId' | 'receiptDigest'> = {
    receiptId,
    schemaVersion: 1,
    verifierVersion: VERIFIER_VERSION,
    evidenceKind,
    runId: params.runId,
    omegaRunId: params.omegaRunId,
    findingId: params.analysis.selectedFinding.findingId,
    findingFingerprint: params.analysis.selectedFinding.fingerprint,
    repoRoot: params.analysis.repoRoot,
    baseCommit: params.analysis.baseCommit,
    headCommit: params.repair.headCommit,
    evidenceBundleId: params.evidence.bundleId,
    evidenceSha256: params.evidence.evidenceSha256,
    patchSha256: params.repair.patchSha256,
    protectedTestsDigest: params.replay.protectedTestsAudit.snapshotDigest,
    protectedTestsPreserved: params.replay.protectedTestsAudit.passed,
    additiveTestFiles: params.replay.protectedTestsAudit.additiveTestFiles,
    differentialVerdict: params.replay.differentialVerdict,
    baseReproducedDefect:
      evidenceKind === 'behavioral_replay' &&
      ['fixed', 'unfixed', 'regressed'].includes(params.replay.differentialVerdict),
    headFixedDefect: params.replay.differentialVerdict === 'fixed',
    headPublicTestsPassed: params.replay.head.publicTestsPassed,
    headPublicTestsOutcome: publicOutcome(params.replay.head),
    sonarGate: params.sonar,
    prState: params.prCandidate.prState,
    prIdempotencyKey: params.prCandidate.idempotencyKey,
    spendSummary: params.spendSummary,
    issuedAt,
    ...(workLane ? { workLane } : {}),
    ...(additiveTestProvenance ? { additiveTestProvenance } : {}),
    ...(rerunStatistics ? { rerunStatistics } : {}),
    ...(isFixtureRepair ? { isFixtureRepair: true } : {}),
  };

  const omegaProofRecord = await params.omegaEngine.recordOmegaProofReceipt(
    unsignedWithoutOmegaProof,
  );

  const unsigned: Omit<CommitBoundReceipt, 'receiptDigest'> = {
    ...unsignedWithoutOmegaProof,
    omegaProofReceiptId: omegaProofRecord.id,
  };

  const receiptDigest = computeReceiptDigest(unsigned);

  return {
    ...unsigned,
    receiptDigest,
  };
}

export function verifyCommitBoundReceipt(
  receipt: CommitBoundReceipt,
  mirrorDir?: string,
): {
  readonly valid: boolean;
  readonly digestValid: boolean;
  readonly commitsPresent: boolean;
  readonly issues: readonly string[];
} {
  const issues: string[] = [];
  const { receiptDigest, ...unsigned } = receipt;
  const expectedDigest = computeReceiptDigest(unsigned);
  const digestValid = expectedDigest === receiptDigest;
  if (!digestValid) {
    issues.push(`Receipt digest mismatch: expected ${expectedDigest}, found ${receiptDigest}`);
  }

  let commitsPresent = true;
  if (mirrorDir) {
    if (!commitExistsInMirror(mirrorDir, receipt.baseCommit)) {
      commitsPresent = false;
      issues.push(`Base commit ${receipt.baseCommit} not found in local mirror.`);
    }
    if (!commitExistsInMirror(mirrorDir, receipt.headCommit)) {
      commitsPresent = false;
      issues.push(`Head commit ${receipt.headCommit} not found in local mirror.`);
    }
  }

  if ((receipt.sonarGate.status !== 'passed' || !receipt.sonarGate.commitBound) && receipt.prState !== 'draft') {
    issues.push(
      `Policy invariant violated: Sonar status is ${receipt.sonarGate.status} (commitBound=${receipt.sonarGate.commitBound}) but prState is ${receipt.prState} (must stay draft).`,
    );
  }

  if (!receipt.protectedTestsPreserved) {
    issues.push('Protected tests were modified or deleted.');
  }

  return {
    valid: issues.length === 0,
    digestValid,
    commitsPresent,
    issues,
  };
}

export interface CandidateReadinessEvaluation {
  readonly ready: boolean;
  readonly prState: 'ready' | 'draft';
  readonly blockers: readonly string[];
}

/**
 * Fail-closed candidate readiness evaluator.
 * Refuses readiness (keeps `draft`) on:
 *  - unbound or unavailable Sonar PR candidate analysis graph
 *  - failed or non-`fixed` differential replay
 *  - protected test mutation
 *  - stale candidate (baseCommit drifted from current repo HEAD, or headCommit mismatch)
 */
export function evaluateCandidateReadiness(params: {
  readonly replay: DifferentialReplayResult;
  readonly sonar: SonarGateResult;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly currentRepoHeadCommit?: string;
}): CandidateReadinessEvaluation {
  const blockers: string[] = [];

  const kind = params.replay.evidenceKind ?? 'behavioral_replay';
  if (params.replay.differentialVerdict !== 'fixed') {
    const kindLabel =
      kind === 'behavioral_replay'
        ? 'Behavioral replay'
        : kind === 'rerun_statistics'
          ? 'Rerun statistics check'
          : 'Static re-check';
    blockers.push(`${kindLabel} did not pass (verdict=${params.replay.differentialVerdict}).`);
  }
  if (!params.replay.protectedTestsAudit.passed) {
    blockers.push('Protected tests integrity check failed.');
  }
  if (params.replay.baseCommit !== params.baseCommit || params.replay.headCommit !== params.headCommit) {
    blockers.push('Stale candidate: replay commits do not match candidate base/head commits.');
  }
  if (params.currentRepoHeadCommit && params.currentRepoHeadCommit !== params.baseCommit) {
    blockers.push(
      `Stale candidate: target baseCommit ${params.baseCommit.slice(0, 12)} drifted from current repo HEAD ${params.currentRepoHeadCommit.slice(0, 12)}.`,
    );
  }
  if (params.sonar.status !== 'passed' || !params.sonar.graphAvailable) {
    blockers.push(`Sonar PR candidate analysis graph is ${params.sonar.status} (unavailable or failed).`);
  }
  if (!params.sonar.commitBound || params.sonar.analyzedCommitSha !== params.headCommit) {
    blockers.push(
      `Unbound Sonar analysis: analyzedCommitSha=${params.sonar.analyzedCommitSha ?? 'none'} does not match headCommit=${params.headCommit}.`,
    );
  }

  const ready = blockers.length === 0;
  return {
    ready,
    prState: ready ? 'ready' : 'draft',
    blockers,
  };
}
