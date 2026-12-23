import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CrewMailbox } from '../src/crew/mailbox.js';
import { OmegaCheckpointEngine } from '../src/omega-checkpoints.js';
import { captureRecoverySnapshot, runAutomatedRecoveryProof, verifyPostRecoveryInvariants, waitForRecovery } from '../src/recovery-proof.js';

const dirs: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-crew-rec-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 })));

describe('recovery proof on the crew', () => {
  it('fails when only 1 of 2 planned kills executed', async () => {
    const stateDir = tmp();
    const cli = path.join(tmp(), 'fake-cli.mjs');
    fs.writeFileSync(cli, `
      import fs from 'node:fs';
      const marker = ${JSON.stringify(path.join(stateDir, 'ran'))};
      if (!fs.existsSync(marker)) { fs.writeFileSync(marker, ''); setInterval(() => {}, 1000); }
    `);
    const proof = await runAutomatedRecoveryProof({
      cliEntryPath: cli, stateDir, shiftCliArgs: [], kills: 2,
      minKillDelaySec: 1, maxKillDelaySec: 2, waitForActiveWorkerTimeoutSec: 30, restartDelayMs: 500,
    });
    expect(proof.executedKills).toBe(1);
    expect(proof.passed).toBe(false);
    expect(fs.readFileSync(path.join(stateDir, 'recovery-proof-report.md'), 'utf8')).toContain('1/2 planned kills executed');
  }, 90_000);

  it.each([true, false])('waits for the requeued delivery to finish (finishes: %s)', async (finishes) => {
    const stateDir = tmp();
    const file = path.join(stateDir, 'crew-run.json');
    const run = { runId: 'r', startedAtMs: 0, deadlineMs: 30_000, resumeCount: 0, status: 'active' };
    fs.writeFileSync(file, JSON.stringify(run));
    const box = await CrewMailbox.open(path.join(stateDir, 'mailbox.json'), 'r');
    await box.send('controller', 'scout', { kind: 'tick', jobId: 'job', attempt: 1, reason: 'run start' });
    await box.claimNext('scout');
    const preKill = await captureRecoverySnapshot({ stateDir, phase: 'pre_kill' });
    const [next] = await box.recoverClaims();
    const resumed = await box.claimNext('scout', undefined, undefined, next!.threadId);
    expect(resumed?.delivery.attempts).toBe(1);
    await box.giveBack(resumed!, 'scout', 'rate limit');
    fs.writeFileSync(file, JSON.stringify({ ...run, resumeCount: 1 }));
    const complete = finishes ? setTimeout(async () => {
      const delivery = await box.claimNext('scout');
      await box.ack(delivery!.deliveryId, 'scout');
    }, 100) : undefined;
    try {
      const { snapshot: postRecovery, timedOut } = await waitForRecovery({ preKill, stateDir, timeoutSec: 1.5 });
      expect(timedOut).toBe(!finishes);
      expect(postRecovery.omegaRuns.filter((r) => r.nightwatchRunId.startsWith('mailbox:'))).toHaveLength(1);
      const proof = verifyPostRecoveryInvariants({ mode: 'manual_reboot', preKill, postRecovery, postKill: null });
      expect(proof.invariants.find((i) => i.name === 'interrupted_run_recovered')?.passed).toBe(finishes);
    } finally {
      clearTimeout(complete);
    }
  });

  it('counts nested ledger spend once without waiving the cap or duplicate checks', async () => {
    const stateDir = tmp();
    fs.writeFileSync(path.join(stateDir, 'crew-run.json'), JSON.stringify({
      runId: 'r', startedAtMs: 0, deadlineMs: 30_000, resumeCount: 1, status: 'active', budgetCapUsd: 1,
    }));
    const snapshot = await captureRecoverySnapshot({ stateDir, phase: 'post_recovery' });
    const job = 'job-0011223344556677';
    const reservation = { attemptIndex: 1, status: 'reserved' as const, settledUsd: null,
      createdAt: snapshot.capturedAt, updatedAt: snapshot.capturedAt };
    const envelope = { ...reservation, runId: job, reservationId: 'outer', reservedUsd: 1, crewEnvelope: true as const };
    const worker = { ...reservation, runId: `${job}-a1`, reservationId: 'inner', reservedUsd: 1 };
    const verify = (...spendReservations: typeof snapshot.spendReservations) => verifyPostRecoveryInvariants({
      preKill: snapshot, postKill: null, postRecovery: { ...snapshot, spendReservations }, mode: 'manual_reboot',
    }).invariants.find((i) => i.name === 'no_double_charged_reservations');
    expect(verify(envelope, worker)).toMatchObject({ passed: true });
    expect(verify(envelope, { ...worker, reservedUsd: 1.01 })).toMatchObject({ passed: false });
    expect(verify(envelope, { ...worker, reservedUsd: 0.5 }, { ...worker, reservedUsd: 0.5, reservationId: 'duplicate' }))
      .toMatchObject({ passed: false });
  });

  it('flags two verified crew jobs for the same finding and base as duplicate PRs', async () => {
    const stateDir = tmp();
    fs.writeFileSync(path.join(stateDir, 'crew-run.json'),
      JSON.stringify({ runId: 'r', startedAtMs: 0, deadlineMs: 1, resumeCount: 0, status: 'active' }));
    const verified = path.join(stateDir, 'crew-tools', 'verified');
    fs.mkdirSync(verified, { recursive: true });
    for (const jobId of ['job-1', 'job-2']) {
      fs.writeFileSync(path.join(verified, `${jobId}.json`),
        JSON.stringify({ commit: jobId, findingId: 'same', replay: { baseCommit: 'base' } }));
    }
    const snap = await captureRecoverySnapshot({ stateDir, phase: 'post_recovery' });
    const result = verifyPostRecoveryInvariants({
      mode: 'manual_reboot', preKill: snap, postKill: null, postRecovery: snap,
    });
    expect(result.invariants.find((i) => i.name === 'no_duplicate_prs')?.passed).toBe(false);
  });

  it('passes two real kills of an idle crew shift with an already verified job (built CLI, local publish)', async () => {
    const dir = tmp();
    const repo = path.join(dir, 'repo');
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    git('init', '-q');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'base');
    const empty = path.join(dir, 'ranking.json');
    fs.writeFileSync(empty, JSON.stringify({ eligibleCandidates: [], laneACandidates: [] }));
    const verificationRunId = 'job-already-verified-verify';
    const omega = await OmegaCheckpointEngine.open(stateDir);
    try {
      const { record } = await omega.ensureRun(verificationRunId, repo);
      await omega.completeVerification(record.id, 'rcpt_already_issued');
    } finally {
      omega.close();
    }

    const proof = await runAutomatedRecoveryProof({
      cliEntryPath: path.resolve('dist', 'cli.js'),
      stateDir,
      shiftCliArgs: ['--repo', repo, '--state-dir', stateDir, '--duration', '150s', '--watch', '--publish', 'local',
        '--scout-ranking', empty, '--allow-fixture-smoke'],
      kills: 2, minKillDelaySec: 3, maxKillDelaySec: 6, waitForActiveWorkerTimeoutSec: 30, restartDelayMs: 1_000,
    });

    const failures = (proof.cycles ?? []).flatMap((c) => c.invariants.filter((i) => !i.passed));
    expect(failures).toEqual([]);
    expect(proof.executedKills).toBe(2);
    expect(proof.passed).toBe(true);
    for (const cycle of proof.cycles ?? []) {
      expect(cycle.preKill.omegaRuns).toContainEqual(expect.objectContaining({
        nightwatchRunId: verificationRunId, status: 'succeeded',
      }));
      expect(cycle.invariants).toContainEqual(expect.objectContaining({
        name: 'interrupted_run_recovered', passed: true, detail: expect.stringContaining('No Omega run was mid-flight'),
      }));
    }
    expect(fs.readFileSync(path.join(stateDir, 'recovery-proof-report.md'), 'utf8')).toContain('this kill did not test recovery');
  }, 300_000);
});
