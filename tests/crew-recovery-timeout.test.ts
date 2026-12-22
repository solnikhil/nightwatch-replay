import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { CrewMailbox } from '../src/crew/mailbox.js';
import { runAutomatedRecoveryProof } from '../src/recovery-proof.js';

it('reports FAIL at the automated wait bound even if the restarted controller keeps running', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-stuck-rec-'));
  try {
    const runFile = path.join(stateDir, 'crew-run.json');
    fs.writeFileSync(runFile, JSON.stringify({ runId: 'stuck', startedAtMs: 0, deadlineMs: 30_000, resumeCount: 0, status: 'active' }));
    const box = await CrewMailbox.open(path.join(stateDir, 'mailbox.json'), 'stuck');
    await box.send('controller', 'scout', { kind: 'tick', jobId: 'stuck', attempt: 1, reason: 'run start' });
    await box.claimNext('scout');
    const cliEntryPath = path.join(stateDir, 'fake-cli.mjs');
    fs.writeFileSync(cliEntryPath, `
      import fs from 'node:fs';
      const file = ${JSON.stringify(runFile)};
      const marker = file + '.marker';
      if (fs.existsSync(marker)) {
        const run = JSON.parse(fs.readFileSync(file));
        fs.writeFileSync(file + '.tmp', JSON.stringify({ ...run, resumeCount: 1 }));
        fs.renameSync(file + '.tmp', file);
      } else fs.writeFileSync(marker, '');
      setInterval(() => {}, 1000);
    `);
    const proof = await runAutomatedRecoveryProof({ cliEntryPath, stateDir, shiftCliArgs: [], kills: 1,
      minKillDelaySec: 1, maxKillDelaySec: 2, restartDelayMs: 100, recoveryTimeoutSec: 1 });
    expect(proof).toMatchObject({ passed: false, executedKills: 1, recoveryTimedOut: true });
    expect(proof.invariants.find((inv) => inv.name === 'interrupted_run_recovered')?.passed).toBe(false);
    expect(fs.readFileSync(path.join(stateDir, 'recovery-proof-report.md'), 'utf8')).toContain('did not recover within the wait bound');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30_000);
