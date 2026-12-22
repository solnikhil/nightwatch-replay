import { expect, it } from 'vitest';
import { verifyPostRecoveryInvariants, type RecoverySnapshot } from '../src/recovery-proof.js';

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

it('rejects unrelated duplicates, conflicting copies, an uncharged kill, and spend over cap', () => {
  expect(proof([killed, retry], false).passed).toBe(false);
  expect(proof([killed, retry, { ...retry, reservationId: 'extra' }]).passed).toBe(false);
  expect(proof([killed, retry, { ...retry, settledUsd: 0 }]).passed).toBe(false);
  expect(proof([{ ...killed, status: 'settled', settledUsd: 0 }, retry]).passed).toBe(false);
  expect(proof([killed, retry], true, 0.8).passed).toBe(false);
});
