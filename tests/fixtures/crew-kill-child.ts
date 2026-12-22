// Child process for tests/crew-kill-controller.test.ts. Not a test itself.
// usage: tsx crew-kill-child.ts <stateDir> <run|resume> <jobCount>
// Runs the real controller with the real lease, mailbox, journal and budget, doing one side effect per job.
import fs from 'node:fs';
import path from 'node:path';
import { CrewBudget } from '../../src/crew/budget.js';
import { runController } from '../../src/crew/controller.js';
import { CrewJournal, JournalBusyError } from '../../src/crew/journal.js';
import { CrewMailbox } from '../../src/crew/mailbox.js';
import type { CrewMessage } from '../../src/crew/messages.js';

const [stateDir, mode, countArg] = process.argv.slice(2) as [string, 'run' | 'resume', string];
const count = Number(countArg);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const mailbox = await CrewMailbox.open(path.join(stateDir, 'mailbox.json'), 'kill');
const journal = CrewJournal.open(path.join(stateDir, 'journal.jsonl'), 1500);
const budget = new CrewBudget(path.join(stateDir, 'budget.jsonl'), {
  nightCapUsd: 100000,
  perJobCapUsd: 1,
  startedAtMs: Date.now() - 1_000_000,
  durationMs: 10_000_000,
});

async function stepWithRetry<T extends import('@future-agi/omega-core').JsonValue>(
  jobId: string,
  stepId: string,
  fn: () => T,
): Promise<T> {
  for (let i = 0; i < 40; i++) {
    try {
      return (await journal.step(jobId, stepId, fn)).result;
    } catch (error) {
      if (!(error instanceof JournalBusyError)) throw error;
      await sleep(250); // the killed run's claim on this step has not expired yet
    }
  }
  throw new Error(`step ${jobId}/${stepId} stayed busy`);
}

let next = 0;
await runController(
  {
    stateDir,
    owner: `${mode}-${process.pid}`,
    deadlineMs: Date.now() + 120_000,
    graceMs: 0,
    leaseMs: 180_000,
    heartbeatMs: 300,
    stopWhenIdle: true,
  },
  {
    async step() {
      if (next >= count) return false;
      const jobId = `job-${next}`;
      next += 1;
      await stepWithRetry(jobId, 'reserve', () => {
        const r = budget.reserve(jobId, 1);
        return { reservation: r.ok ? r.id : null };
      });
      await stepWithRetry(jobId, 'effect', () => {
        fs.appendFileSync(path.join(stateDir, 'effects.jsonl'), `${JSON.stringify({ jobId, pid: process.pid })}\n`);
        return { done: true };
      });
      await mailbox.send('scout', 'fixer', {
        kind: 'fix_job',
        jobId,
        attempt: 1,
        finding: { n: next },
        repoBase: 'abcdef1',
        budgetUsd: 1,
      } as CrewMessage);
      if (mode === 'run' && next === 5) fs.writeFileSync(path.join(stateDir, 'BARRIER'), String(Date.now()));
      return true;
    },
    finish() {
      fs.appendFileSync(path.join(stateDir, 'finished.log'), `${mode} ${process.pid}\n`);
    },
  },
);
process.exit(0);
