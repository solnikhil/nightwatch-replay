/**
 * The crew loop: one unit of work per step (a due SonarQube check, or one delivery for one role), with every
 * handoff sent through the mailbox and logged in one line. A role that throws leaves its delivery claimed, so it is
 * redelivered after the lease and ends as `needs_human` when its attempts run out.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CrewBudget } from './budget.js';
import { runController, StepFailure, type ControllerConfig, type ControllerResult, type StepContext } from './controller.js';
import { CrewJournal } from './journal.js';
import { CrewMailbox, type CrewRole } from './mailbox.js';
import type { CrewMessage } from './messages.js';
import * as fixer from './roles/fixer.js';
import * as publisher from './roles/publisher.js';
import type { Outgoing, RoleContext } from './roles/role.js';
import * as scout from './roles/scout.js';
import * as verifier from './roles/verifier.js';
import { RunLog } from './runlog.js';

export interface CrewTools {
  readonly scout: scout.ScoutTools;
  readonly fixer: fixer.FixerTools;
  readonly verifier: verifier.VerifierTools;
  readonly publisher: publisher.PublisherTools;
}

export interface CrewConfig extends Omit<ControllerConfig, 'log' | 'owner'> {
  readonly runId: string;
  readonly nightCapUsd: number;
  readonly perJobCapUsd: number;
  readonly maxJobs: number;
  readonly sonarWait?: publisher.SonarWaitPolicy;
  readonly claimLeaseMs?: number;
}

export interface CrewRunResult extends ControllerResult {
  readonly reportPath: string;
  readonly logPath: string;
}

type Role = 'scout' | 'fixer' | 'verifier' | 'publisher';
/** Later stages first, so work in hand finishes before new work starts. */
const ORDER: readonly Role[] = ['publisher', 'verifier', 'fixer', 'scout'];

export async function runCrew(config: CrewConfig, tools: CrewTools): Promise<CrewRunResult> {
  const now = config.now ?? Date.now;
  fs.mkdirSync(config.stateDir, { recursive: true });
  const file = (name: string) => path.join(config.stateDir, name);
  const log = new RunLog(file('runs'), config.runId);
  const mailbox = await CrewMailbox.open(file('mailbox.json'), config.runId);
  const journal = CrewJournal.open(file('journal.json'));
  const waits = new publisher.WaitStore(file('sonar-waits.json'));
  // Pacing is measured from the first start, so a restart does not count as a new shift.
  if (!fs.existsSync(file('shift-start'))) fs.writeFileSync(file('shift-start'), String(now()));
  const startedAtMs = Number(fs.readFileSync(file('shift-start'), 'utf8')) || now();
  const budget = new CrewBudget(file('budget.jsonl'), {
    nightCapUsd: config.nightCapUsd,
    perJobCapUsd: config.perJobCapUsd,
    startedAtMs,
    durationMs: Math.max(1, config.deadlineMs - startedAtMs),
    now,
  });
  const policy = config.sonarWait ?? publisher.DEFAULT_SONAR_WAIT;
  const reportPath = file('crew-report.md');

  const send = async (from: CrewRole, out: readonly Outgoing[]): Promise<void> => {
    for (const { to, message, why } of out) {
      const { created } = await mailbox.send(from, to, message);
      const commit = message.commit ? ` ${message.commit.slice(0, 10)}` : '';
      if (created) log.write(from, message.jobId, 'handoff', `${from} -> ${to}: ${message.kind}${commit} because ${why}`);
    }
  };

  const dispatch = (role: Role, message: CrewMessage, context: RoleContext): Promise<Outgoing[]> => {
    if (role === 'scout') {
      const note = (jobId: string, text: string) => log.write('scout', jobId, 'skipped', text);
      return scout.handle(message, { ...context, tools: tools.scout, maxJobs: config.maxJobs, note });
    }
    if (role === 'fixer') return fixer.handle(message, { ...context, tools: tools.fixer });
    if (role === 'verifier') return verifier.handle(message, { ...context, tools: tools.verifier });
    return publisher.handle(message, { ...context, tools: tools.publisher, waits });
  };

  const guarded = async <T>(role: CrewRole, jobId: string, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw new StepFailure(role, jobId, error instanceof Error ? error.message : String(error));
    }
  };

  const step = async (ctx: StepContext): Promise<boolean | 'waiting'> => {
    const context: RoleContext = { journal, budget, now, signal: ctx.signal };
    const due = waits.due(now());
    if (due) {
      await guarded('publisher', due.message.jobId, async () =>
        send('publisher', await publisher.poll(due, { ...context, tools: tools.publisher, waits, policy })),
      );
      return true;
    }
    for (const role of ORDER) {
      if (role === 'fixer' && (!ctx.acceptNewFixerJobs || budget.mustWait())) continue;
      const claim = await mailbox.claimNext(role, config.claimLeaseMs, new Date(now()).toISOString());
      if (!claim) continue;
      const stopRenewing = mailbox.keepAlive(claim.deliveryId, config.claimLeaseMs);
      try {
        await guarded(role, claim.message.jobId, async () => {
          await send(role, await dispatch(role, claim.message, context));
          await mailbox.ack(claim.deliveryId, role);
        });
      } finally {
        stopRenewing();
      }
      return true;
    }
    // Waits and lapsing claims are still work to come, so an idle-stopping run must not end on them.
    const pending = (await mailbox.deliveries()).some(
      (d) => (d.status === 'queued' || d.status === 'claimed') && ORDER.includes(d.message.to.id as Role) &&
        (d.message.to.id !== 'fixer' || ctx.acceptNewFixerJobs),
    );
    if (!pending && Object.keys(waits.all()).length === 0) return false;
    await ctx.sleep(config.idleMs ?? 2_000);
    return 'waiting';
  };

  await send('controller', [
    { to: 'scout', message: { kind: 'tick', jobId: config.runId, attempt: 1, reason: 'run start' }, why: 'run start' },
  ]);
  const result = await runController(
    { ...config, owner: `${config.runId}:${process.pid}`, log },
    {
      step,
      async onStepError(failure) {
        if (!failure.giveUp || failure.jobId === '-') return;
        await send('controller', [
          {
            to: 'reporter',
            message: { kind: 'needs_human', jobId: failure.jobId, attempt: 1, reason: failure.message || 'step failed' },
            why: 'the run stopped on repeated failures',
          },
        ]);
      },
      async finish(reason) {
        await mailbox.escalateDeadLetters();
        const outcomes = (await mailbox.deliveries())
          .filter((d) => d.message.to.id === 'reporter' || d.message.to.id === 'watcher')
          .map((d) => `- ${String(d.message.content)}`);
        const waiting = Object.entries(waits.all()).map(([jobId, w]) => `- ${jobId}: PR #${w.pr} still waiting for SonarQube`);
        fs.writeFileSync(reportPath, [`# Crew run ${config.runId}`, `ended: ${reason}`, ...outcomes, ...waiting, ''].join('\n'));
      },
    },
  );
  return { ...result, reportPath, logPath: log.logPath };
}
