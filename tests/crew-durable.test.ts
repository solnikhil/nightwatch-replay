import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CrewBudget } from '../src/crew/budget.js';
import { runController, StepFailure } from '../src/crew/controller.js';
import { CrewJournal, JournalBusyError, JournalStepError } from '../src/crew/journal.js';
import { LeaseHeldError, RunLease } from '../src/crew/lease.js';
import { CrewMailbox } from '../src/crew/mailbox.js';
import type { CrewMessage } from '../src/crew/messages.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nw-crew-'));
const job = (id: string, extra: Partial<CrewMessage> = {}): CrewMessage =>
  ({ kind: 'fix_job', jobId: id, attempt: 1, finding: { rule: 'x' }, repoBase: 'abcdef1', budgetUsd: 1, ...extra }) as CrewMessage;

describe('mailbox', () => {
  const at = (ms: number) => new Date(Date.parse('2030-01-01T00:00:00Z') + ms).toISOString();
  const openBox = () => CrewMailbox.open(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-box-')), 'm.json'), 'r');

  it('turns a delivery that used up its attempts into a visible needs_human, once', async () => {
    const box = await openBox();
    await box.send('scout', 'fixer', job('j1'));
    for (let i = 0; i < 5; i++) expect(await box.claimNext('fixer', 1000, at(i * 2000))).toBeDefined();
    expect(await box.claimNext('fixer', 1000, at(20_000))).toBeUndefined();
    await box.escalateDeadLetters();
    const toReporter = (await box.deliveries()).filter((d) => d.message.to.id === 'reporter');
    expect(toReporter).toHaveLength(1);
    expect(String(toReporter[0]!.message.content)).toContain('needs_human');
  });

  it('keeps a renewed claim past its lease, and lets it lapse when renewing stops', async () => {
    const box = await openBox();
    await box.send('scout', 'fixer', job('j1'));
    const first = (await box.claimNext('fixer', 1000, at(0)))!;
    box.renew(first.deliveryId, 1000, at(900));
    expect(await box.claimNext('fixer', 1000, at(1500))).toBeUndefined();
    expect((await box.claimNext('fixer', 1000, at(3000)))?.deliveryId).toBe(first.deliveryId);
    await box.ack(first.deliveryId, 'fixer');
    expect(await box.claimNext('fixer', 1000, at(9000))).toBeUndefined();
  });

  it('sends once per handoff, claims under a lease, refuses a second claim, and acks', async () => {
    const dir = tmp();
    const box = await CrewMailbox.open(path.join(dir, 'mailbox.json'), 'r1');
    const first = await box.send('scout', 'fixer', job('j1'));
    const again = await box.send('scout', 'fixer', job('j1'));
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.delivery.id).toBe(first.delivery.id);
    expect(await box.deliveries()).toHaveLength(1);

    const claimed = await box.claimNext('fixer', 60_000);
    expect(claimed?.message.jobId).toBe('j1');
    expect(await box.claimNext('fixer', 60_000)).toBeUndefined(); // double claim refused while the lease is live
    expect(await box.claimNext('verifier')).toBeUndefined(); // addressed to someone else

    await box.ack(claimed!.deliveryId, 'fixer');
    expect(await box.claimNext('fixer')).toBeUndefined();
    const snap = await box.snapshot();
    expect(snap.summary.acknowledgedCount).toBe(1);
  });

  it('hands a claim back after the lease expires', async () => {
    const box = await CrewMailbox.open(path.join(tmp(), 'm.json'), 'r2');
    await box.send('scout', 'fixer', job('j2'));
    const t0 = new Date('2026-12-22T00:00:00Z').getTime();
    const a = await box.claimNext('fixer', 1000, new Date(t0).toISOString());
    expect(a).toBeDefined();
    expect(await box.claimNext('fixer', 1000, new Date(t0 + 500).toISOString())).toBeUndefined();
    const b = await box.claimNext('fixer', 1000, new Date(t0 + 2000).toISOString());
    expect(b?.deliveryId).toBe(a!.deliveryId);
  });

  it('refuses a sender/recipient pair the plan does not allow', async () => {
    const box = await CrewMailbox.open(path.join(tmp(), 'm.json'), 'r3');
    await expect(box.send('publisher', 'fixer', job('j3'))).rejects.toThrow();
  });

  it('reopens the same file after a restart and keeps its deliveries', async () => {
    const file = path.join(tmp(), 'm.json');
    const one = await CrewMailbox.open(file, 'r4');
    await one.send('scout', 'fixer', job('j4'));
    const two = await CrewMailbox.open(file, 'r4');
    expect((await two.deliveries()).map((d) => d.status)).toEqual(['queued']);
    expect((await two.send('scout', 'fixer', job('j4'))).created).toBe(false);
  });
});

describe('journal', () => {
  it('runs a step once and replays its result, also from a new journal object on the same file', async () => {
    const file = path.join(tmp(), 'journal.jsonl');
    let calls = 0;
    const a = CrewJournal.open(file, 200);
    const r1 = await a.step('job1', 'fixer:result', () => ({ commit: 'abc', n: ++calls }));
    expect(r1).toEqual({ result: { commit: 'abc', n: 1 }, replayed: false });
    const b = CrewJournal.open(file, 200);
    const r2 = await b.step('job1', 'fixer:result', () => ({ commit: 'zzz', n: ++calls }));
    expect(r2.replayed).toBe(true);
    expect(r2.result).toEqual({ commit: 'abc', n: 1 });
    expect(calls).toBe(1);
    expect(await b.result('job1', 'fixer:result')).toEqual({ commit: 'abc', n: 1 });
    expect(await b.result('job1', 'nope')).toBeUndefined();
  });

  it('keeps jobs and steps apart', async () => {
    const j = CrewJournal.open(path.join(tmp(), 'j.jsonl'), 200);
    let calls = 0;
    await j.step('a', 's1', () => ++calls);
    await j.step('a', 's2', () => ++calls);
    await j.step('b', 's1', () => ++calls);
    expect(calls).toBe(3);
  });

  it('reports a throwing step as a step error, not a result', async () => {
    const j = CrewJournal.open(path.join(tmp(), 'j.jsonl'), 200);
    await expect(
      j.step('a', 's', () => {
        throw new Error('boom');
      }),
    ).rejects.toBeInstanceOf(JournalStepError);
    expect(await j.result('a', 's')).toBeUndefined();
  });

  it('lets a restarted controller take over an orphaned journal step immediately', async () => {
    const file = path.join(tmp(), 'j.jsonl');
    const first = CrewJournal.open(file, 60_000);
    await first.step('orphan', 'finished', () => 1);
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    // The old driver has no result, as if killed immediately after acquiring its step claim.
    void first.step('orphan', 'open', () => { entered(); return new Promise<number>(() => {}); });
    await started;
    const second = CrewJournal.open(file, 60_000);
    await second.recoverClaims();
    expect(await second.step('orphan', 'open', () => 2)).toEqual({ result: 2, replayed: false });
    expect(await second.step('orphan', 'finished', () => 3)).toEqual({ result: 1, replayed: true });
  });

  it('refuses a step another driver left started until its lease passes', async () => {
    const file = path.join(tmp(), 'j.jsonl');
    const first = CrewJournal.open(file, 400);
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const running = first.step('a', 's', async () => {
      await hold;
      return 1;
    });
    await new Promise((r) => setTimeout(r, 100));
    const second = CrewJournal.open(file, 400);
    await expect(second.step('a', 's', () => 2)).rejects.toBeInstanceOf(JournalBusyError);
    release();
    await running;
  });
});

describe('budget', () => {
  const cfg = (now: () => number) => ({
    nightCapUsd: 10,
    perJobCapUsd: 4,
    startedAtMs: 0,
    durationMs: 1000,
    now,
  });

  it('writes the reservation before spending and keeps it after a restart', () => {
    const file = path.join(tmp(), 'budget.jsonl');
    const a = new CrewBudget(file, cfg(() => 0));
    const r = a.reserve('job1', 1);
    expect(r.ok).toBe(true);
    const b = new CrewBudget(file, cfg(() => 0));
    expect(b.committedUsd()).toBe(4);
    expect(b.unsettled()).toHaveLength(1);
  });

  it('charges a killed session (no settle row) in full and a settled one at its real cost', () => {
    const file = path.join(tmp(), 'budget.jsonl');
    const b = new CrewBudget(file, cfg(() => 900));
    const killed = b.reserve('killed', 1);
    const done = b.reserve('done', 1);
    expect(killed.ok && done.ok).toBe(true);
    if (done.ok) b.settle(done.id, 1.25);
    expect(b.committedUsd()).toBe(5.25);
  });

  it('gives the retry half the cap, and a crash retry is a new reservation inside the same night cap', () => {
    const b = new CrewBudget(path.join(tmp(), 'b.jsonl'), cfg(() => 900));
    expect(b.capFor(2)).toBe(2);
    b.reserve('j', 1);
    const retry = b.reserve('j', 1); // crash retry of attempt 1: new reservation, both counted
    expect(retry.ok).toBe(true);
    expect(b.committedUsd()).toBe(8);
    const third = b.reserve('k', 1); // 8 + 4 > 10: refused
    expect(third.ok).toBe(false);
    expect(b.committedUsd()).toBe(8);
  });

  it('never exceeds the night cap and reports exhaustion', () => {
    const b = new CrewBudget(path.join(tmp(), 'b.jsonl'), cfg(() => 900));
    b.reserve('a', 1);
    b.reserve('b', 1);
    expect(b.exhausted()).toBe(false); // 2 left: room for one retry-sized session
    expect(b.reserve('c', 1).ok).toBe(false); // but not a full one
    expect(b.reserve('c', 2).ok).toBe(true);
    expect(b.exhausted()).toBe(true);
    expect(b.committedUsd()).toBe(10);
    expect(b.reserve('d', 2).ok).toBe(false);
  });

  it('skips a torn last line without losing earlier rows', () => {
    const file = path.join(tmp(), 'b.jsonl');
    const b = new CrewBudget(file, cfg(() => 900)); // late in the window, so pacing does not hold the second one
    b.reserve('a', 1);
    fs.appendFileSync(file, '{"t":"reserve","id":"x');
    expect(b.committedUsd()).toBe(8); // the torn line may have been a reservation: one full cap
    b.reserve('c', 2);
    expect(b.rows()).toHaveLength(2); // the new row is not glued onto the torn one
    expect(b.committedUsd()).toBe(10);
  });

  it('refuses to settle an unknown reservation', () => {
    const b = new CrewBudget(path.join(tmp(), 'b.jsonl'), cfg(() => 0));
    expect(() => b.settle('nope', 1)).toThrow(/unknown reservation/);
  });
});

describe('lease', () => {
  it('refuses a live local holder until its lease expires, even if the PID is still in use', () => {
    const file = path.join(tmp(), 'lease.json');
    let now = 1_000;
    const a = RunLease.acquire(file, 'a', 1000, () => now);
    expect(() => RunLease.acquire(file, 'b', 1000, () => now)).toThrow(LeaseHeldError);
    expect(a.renew()).toBe(true);
    now += 1500;
    expect(a.renew()).toBe(false);
    // The saved PID is this live process, standing in for a recycled one.
    const b = RunLease.acquire(file, 'b', 1000, () => now);
    a.release();
    expect(b.held()).toBe(true);
    b.release();
    expect(fs.existsSync(file)).toBe(false);
  });

  it.each([undefined, 'different-host.invalid'])('uses expiry for an older or remote lease (%s)', (host) => {
    const file = path.join(tmp(), 'lease.json');
    let now = 1000;
    const a = RunLease.acquire(file, 'a', 1000, () => now);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...saved, host, pid: host ? saved.pid : undefined }));
    expect(() => RunLease.acquire(file, 'b', 1000, () => now)).toThrow(LeaseHeldError);
    now += 1500;
    const b = RunLease.acquire(file, 'b', 1000, () => now);
    expect(a.renew()).toBe(false);
    a.release();
    expect(b.held()).toBe(true);
    b.release();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('treats a corrupt lease file as expired', () => {
    const file = path.join(tmp(), 'lease.json');
    fs.writeFileSync(file, '{"owner":');
    expect(RunLease.acquire(file, 'a').held()).toBe(true);
  });
});

describe('controller', () => {
  it('stops on the STOP file, still calls finish once, and releases the lease', async () => {
    const dir = tmp();
    let finished = 0;
    let stopped = 0;
    const result = await runController(
      { stateDir: dir, owner: 'c1', deadlineMs: Date.now() + 60_000, graceMs: 0, idleMs: 20, stopPollMs: 20 },
      {
        step: async (ctx) => {
          fs.writeFileSync(path.join(dir, 'STOP'), 'operator asked');
          await ctx.sleep(5000);
          return true;
        },
        onStop: () => void stopped++,
        finish: () => void finished++,
      },
    );
    expect(result.reason).toBe('stop_file');
    expect([finished, stopped]).toEqual([1, 1]);
    expect(fs.existsSync(path.join(dir, 'controller.lease'))).toBe(false);
  });

  it('refuses new Fixer jobs inside the grace period and ends at the deadline', async () => {
    const dir = tmp();
    const seen: boolean[] = [];
    const result = await runController(
      { stateDir: dir, owner: 'c', deadlineMs: Date.now() + 300, graceMs: 200, idleMs: 20 },
      {
        step: async (ctx) => {
          seen.push(ctx.acceptNewFixerJobs);
          await ctx.sleep(30);
          return true;
        },
        finish: () => undefined,
      },
    );
    expect(result.reason).toBe('deadline');
    expect(seen[0]).toBe(true);
    expect(seen.at(-1)).toBe(false);
  });

  it('finishes (Reporter) even when a step throws', async () => {
    let finished = false;
    const result = await runController(
      { stateDir: tmp(), owner: 'c', deadlineMs: Date.now() + 5000, graceMs: 0, maxConsecutiveFailures: 1 },
      {
        step: () => Promise.reject(new Error('role crashed')),
        finish: () => void (finished = true),
      },
    );
    expect(result).toMatchObject({ reason: 'step_error', error: 'role crashed' });
    expect(finished).toBe(true);
  });

  it('keeps going after one bad job and stops only after N failures in a row', async () => {
    let calls = 0;
    const seen: Array<[string, string, boolean]> = [];
    const result = await runController(
      { stateDir: tmp(), owner: 'c', deadlineMs: Date.now() + 5000, graceMs: 0, maxConsecutiveFailures: 3, errorBackoffMs: 1 },
      {
        step: async () => {
          calls++;
          if (calls === 2) return true;
          throw new StepFailure('fixer', `job${calls}`, 'bad job');
        },
        onStepError: (f) => void seen.push([f.role, f.jobId, f.giveUp]),
        finish: () => undefined,
      },
    );
    expect(result.reason).toBe('step_error');
    expect(calls).toBe(5);
    expect(seen).toEqual([
      ['fixer', 'job1', false],
      ['fixer', 'job3', false],
      ['fixer', 'job4', false],
      ['fixer', 'job5', true],
    ]);
  });

  it('a second controller on the same state dir exits with LeaseHeldError and runs nothing', async () => {
    const dir = tmp();
    let secondSteps = 0;
    const first = runController(
      { stateDir: dir, owner: 'one', deadlineMs: Date.now() + 5000, graceMs: 0, idleMs: 10, stopWhenIdle: false },
      {
        step: async (ctx) => {
          await expect(
            runController(
              { stateDir: dir, owner: 'two', deadlineMs: Date.now() + 5000, graceMs: 0 },
              { step: async () => void secondSteps++ as unknown as boolean, finish: () => undefined },
            ),
          ).rejects.toBeInstanceOf(LeaseHeldError);
          fs.writeFileSync(path.join(dir, 'STOP'), 'done');
          await ctx.sleep(1000);
          return true;
        },
        finish: () => undefined,
      },
    );
    expect((await first).reason).toBe('stop_file');
    expect(secondSteps).toBe(0);
  });

  it('ends with idle_done when asked to stop at idle', async () => {
    const result = await runController(
      { stateDir: tmp(), owner: 'c', deadlineMs: Date.now() + 5000, graceMs: 0, stopWhenIdle: true },
      { step: async () => false, finish: () => undefined },
    );
    expect(result.reason).toBe('idle_done');
  });
});
