import { expect, it } from 'vitest';
import {
  renderRecoveryProofMarkdown,
  reverifySavedRecoveryProof,
  sanitizeRecoveryProofForExport,
  summarizeRecoveryReservations,
  verifyPostRecoveryInvariants,
  type RecoverySnapshot,
} from '../src/recovery-proof.js';

const job = 'job-0123456789abcdef';
const firstAt = '2026-01-01T00:00:00.000Z';
const cutAt = '2026-01-01T00:00:01.000Z';
const retryAt = '2026-01-01T00:00:02.000Z';
const lastAt = '2026-01-01T00:00:03.000Z';
type Row = RecoverySnapshot['spendReservations'][number];
const killed: Row = { reservationId: 'first', runId: job, attemptIndex: 1, crewEnvelope: true,
  createdAt: firstAt, updatedAt: firstAt, status: 'reserved', reservedUsd: 0.4, settledUsd: null };
const retry: Row = { ...killed, reservationId: 'retry', createdAt: retryAt, updatedAt: retryAt, status: 'settled', settledUsd: 0.4885 };

function snapshot(phase: RecoverySnapshot['phase'], rows: Row[], active: boolean, cap = 1): RecoverySnapshot {
  return {
    capturedAt: phase === 'post_recovery' ? lastAt : cutAt,
    phase, stateDir: 'test', controllerPid: null,
    shiftRun: { shiftId: 'shift', budgetCapUsd: cap, resumeCount: phase === 'post_recovery' ? 1 : 0 } as RecoverySnapshot['shiftRun'],
    omegaRuns: active ? [{ omegaRunId: 'fix', nightwatchRunId: 'fix', status: 'running', lastCompletedStage: null,
      checkpointReasons: [], activeCrewFix: { jobId: job, attempt: 1 } }] : [],
    spendReservations: rows, unsettledReservations: rows.filter((r) => r.status === 'reserved'),
    activeWorkerLeases: [], ledgerPrCandidates: [], openGitHubPrs: [], liveProcessTree: [], liveTirionPids: [],
  };
}

function proof(rows: Row[], active = true, cap = 1) {
  return verifyPostRecoveryInvariants({ mode: 'automated_taskkill',
    preKill: snapshot('pre_kill', [killed], active), postKill: snapshot('post_kill', [killed], active),
    postRecovery: snapshot('post_recovery', rows, false, cap),
  }).invariants.find(({ name }) => name === 'no_double_charged_reservations')!;
}

it('counts copies of the same reservation by ID and leaves the killed session charged', () => {
  const inner = { ...retry, reservationId: 'sqlite-detail', crewEnvelope: undefined, runId: `${job}-a1` };
  expect(proof([killed, { ...killed }, retry, { ...retry }, inner])).toMatchObject({
    passed: true, detail: expect.stringContaining('committed $0.8885'),
  });
});

it('counts distinct crew envelope reservations rather than double-counting inner ledger settlements', () => {
  const rows: Row[] = [];
  const amounts = [
    0.071751, 0.042706, 0.076087, 0.067221, 0.072213, 0.069084, 0.071011,
    0.059162, 0.040227, 0.038668, 0.041009, 0.039992, 0.03676,
  ];
  for (let i = 0; i < amounts.length; i++) {
    const jobId = `job-${i.toString(16).padStart(16, '0')}`;
    const usd = amounts[i]!;
    rows.push(
      { reservationId: `res_${i}`, runId: `${jobId}-a1`, attemptIndex: 1, status: 'settled', reservedUsd: 0.35, settledUsd: usd, createdAt: firstAt, updatedAt: retryAt },
      { reservationId: `rsv-${jobId}-a1`, runId: jobId, attemptIndex: 1, crewEnvelope: true, status: 'settled', reservedUsd: 0.35, settledUsd: usd, createdAt: firstAt, updatedAt: retryAt },
    );
  }
  const summary = summarizeRecoveryReservations(rows);
  expect(summary.rawRecordCount).toBe(26);
  expect(summary.distinctReservationCount).toBe(13);
  expect(summary.settledCount).toBe(13);
  expect(summary.coveredInnerCount).toBe(13);
  expect(summary.committedUsd).toBe(0.725891);

  const pre = snapshot('pre_kill', rows, false, 8);
  const post = snapshot('post_recovery', rows, false, 8);
  const verified = verifyPostRecoveryInvariants({
    mode: 'automated_taskkill',
    preKill: { ...pre, stateDir: 'C:\\Users\\private-user\\project\\.nightwatch-crew-v3' },
    postKill: snapshot('post_kill', rows, false, 8),
    postRecovery: { ...post, stateDir: 'C:\\Users\\private-user\\project\\.nightwatch-crew-v3' },
  });
  const spendInv = verified.invariants.find((i) => i.name === 'no_double_charged_reservations')!;
  expect(spendInv.passed).toBe(true);
  expect(spendInv.detail).toContain('13 distinct spend reservations (13 settled; 13 inner ledger settlements matched to crew envelopes)');
  expect(spendInv.detail).toContain('committed $0.725891 <= $8.00 cap');
  expect(spendInv.detail).not.toContain('26 distinct spend reservations');

  const rebuilt = sanitizeRecoveryProofForExport(reverifySavedRecoveryProof(verified, {
    provenance: {
      rebuiltFrom: 'nightwatch-crew-v3',
      originalVerifiedAt: verified.verifiedAt,
      sourceShiftId: 'shift',
      sourceSnapshots: ['pre-kill-1-snapshot.json', 'post-recovery-1-snapshot.json'],
      budgetLogSummary: { totalEvents: 26, reserveEvents: 13, settleEvents: 13, distinctReservations: 13, committedUsd: 0.725891 },
      note: 'Re-verified from original snapshots.',
    },
  }));
  expect(rebuilt.preKill.stateDir).toBe('nightwatch-crew-v3');
  const md = renderRecoveryProofMarkdown(rebuilt);
  expect(md).toContain('distinct reservations=13 (13 settled, committed $0.725891)');
  expect(md).toContain('26 events (13 reserve + 13 settle = 13 distinct reservations, committed $0.725891)');
  expect(md).not.toContain('private-user');
});

it('rejects unrelated duplicates, conflicting copies, an uncharged kill, and spend over cap', () => {
  expect(proof([killed, retry], false).passed).toBe(false);
  expect(proof([killed, retry, { ...retry, reservationId: 'extra' }]).passed).toBe(false);
  expect(proof([killed, retry, { ...retry, settledUsd: 0 }]).passed).toBe(false);
  expect(proof([{ ...killed, status: 'settled', settledUsd: 0 }, retry]).passed).toBe(false);
  expect(proof([killed, retry], true, 0.8).passed).toBe(false);
});
