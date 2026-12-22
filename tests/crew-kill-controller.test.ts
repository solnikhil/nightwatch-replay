import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CrewBudget } from '../src/crew/budget.js';
import { CrewJournal } from '../src/crew/journal.js';
import { LeaseHeldError, RunLease } from '../src/crew/lease.js';
import { CrewMailbox } from '../src/crew/mailbox.js';

const CHILD = path.resolve('tests/fixtures/crew-kill-child.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function startChild(stateDir: string, mode: 'run' | 'resume', count: number) {
  const child = spawn(process.execPath, ['--import', 'tsx', CHILD, stateDir, mode, String(count)], {
    stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
  });
  let stderr = '';
  child.stderr!.on('data', (data) => { stderr += String(data); });
  const closed = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.once('close', (code, signal) => resolve({ code, signal })),
  );
  return { child, closed, errors: () => stderr };
}

const readJsonl = (file: string): Array<Record<string, string>> =>
  fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
        try {
          return [JSON.parse(l) as Record<string, string>];
        } catch {
          return [];
        }
      })
    : [];

describe('real kill of a controller in the middle of mailbox, journal and budget writes', () => {
  it('restarts without losing a recorded step, repeating a finished one, or double-queuing a handoff', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-kill-'));
    const run = startChild(dir, 'run', 5000);

    const barrier = path.join(dir, 'BARRIER');
    for (let i = 0; i < 400 && !fs.existsSync(barrier); i++) await sleep(100);
    expect(fs.existsSync(barrier), run.errors()).toBe(true);
    const leaseFile = path.join(dir, 'controller.lease');
    expect(() => RunLease.acquire(leaseFile, 'intruder')).toThrow(LeaseHeldError);
    await sleep(Math.floor(Math.random() * 150)); // land somewhere inside the next job's writes
    run.child.kill('SIGKILL'); // hard kill: no handlers, no release, no finish
    const killed = await run.closed;
    expect(killed.signal).toBe('SIGKILL');
    expect(fs.existsSync(path.join(dir, 'finished.log'))).toBe(false);

    // The lease would still have minutes remaining without dead-PID detection.
    expect(JSON.parse(fs.readFileSync(leaseFile, 'utf8')).expiresAtMs - Date.now()).toBeGreaterThan(120_000);

    // What the killed run had durably recorded before it died.
    const journalBefore = CrewJournal.open(path.join(dir, 'journal.jsonl'), 1500);
    const effectDone: string[] = [];
    for (let i = 0; i < 60; i++) {
      if (await journalBefore.result(`job-${i}`, 'effect')) effectDone.push(`job-${i}`);
    }
    expect(effectDone.length).toBeGreaterThanOrEqual(5);
    const spentBefore = new CrewBudget(path.join(dir, 'budget.jsonl'), {
      nightCapUsd: 100000, perJobCapUsd: 1, startedAtMs: 0, durationMs: 1,
    }).committedUsd();

    // Restart without waiting for the killed controller's lease to expire.
    const resume = startChild(dir, 'resume', 60);
    const result = await Promise.race([resume.closed, sleep(100_000).then(() => 'timeout' as const)]);
    expect(result, resume.errors()).not.toBe('timeout');
    expect((result as { code: number | null }).code, resume.errors()).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'finished.log'), 'utf8')).toMatch(/^resume /m);

    // Side effects: a step that was recorded before the kill never ran again; any step may run at most twice
    // (the one in flight at the kill), never more.
    const perJob = new Map<string, number>();
    for (const row of readJsonl(path.join(dir, 'effects.jsonl'))) {
      perJob.set(row['jobId']!, (perJob.get(row['jobId']!) ?? 0) + 1);
    }
    for (const id of effectDone) expect(perJob.get(id), `${id} was recorded before the kill`).toBe(1);
    for (let i = 0; i < 60; i++) {
      const n = perJob.get(`job-${i}`) ?? 0;
      expect(n, `job-${i}`).toBeGreaterThanOrEqual(1);
      expect(n, `job-${i}`).toBeLessThanOrEqual(2);
    }

    // Mailbox: opens cleanly after the kill; no handoff queued twice; every job present.
    const box = await CrewMailbox.open(path.join(dir, 'mailbox.json'), 'kill');
    const deliveries = await box.deliveries();
    const ids = deliveries.map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length);
    const jobs = new Set(deliveries.map((d) => String(JSON.parse(String(d.message.content)).jobId)));
    for (let i = 0; i < 60; i++) expect(jobs.has(`job-${i}`)).toBe(true);

    // Budget: the killed run's unsettled reservations are still charged in full; nothing was dropped.
    const budget = new CrewBudget(path.join(dir, 'budget.jsonl'), {
      nightCapUsd: 100000, perJobCapUsd: 1, startedAtMs: 0, durationMs: 1,
    });
    expect(budget.committedUsd()).toBeGreaterThanOrEqual(spentBefore);
    expect(budget.unsettled().length).toBe(budget.rows().filter((r) => r.t === 'reserve').length);
  }, 180_000);
});
