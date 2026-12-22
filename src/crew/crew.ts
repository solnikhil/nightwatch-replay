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
import { RunLease } from './lease.js';
import { PauseStore, ServiceLimitError, type Service } from './limits.js';
import { CrewMailbox, type CrewRole } from './mailbox.js';
import type { CrewMessage } from './messages.js';
import * as fixer from './roles/fixer.js';
import * as publisher from './roles/publisher.js';
import type { Outgoing, RoleContext } from './roles/role.js';
import * as scout from './roles/scout.js';
import * as verifier from './roles/verifier.js';
import { Watcher, type WatchConfig } from './roles/watcher.js';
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
  /** Without it a PR that passes everything stays a draft. */
  readonly allowPromoteReady?: boolean;
  readonly sonarWait?: publisher.SonarWaitPolicy;
  readonly claimLeaseMs?: number;
  readonly watch?: WatchConfig;
}

export interface CrewRunResult extends ControllerResult {
  readonly reportPath: string;
  readonly logPath: string;
}

type Role = 'scout' | 'fixer' | 'verifier' | 'publisher';
/** Later stages first, so work in hand finishes before new work starts. */
const ORDER: readonly Role[] = ['publisher', 'verifier', 'fixer', 'scout'];
/** A role waits while a service it calls is limited; the others carry on. */
const NEEDS: Record<Role, readonly Service[]> = {
  publisher: ['github', 'sonarqube'],
  verifier: [],
  fixer: ['claude'],
  scout: ['github', 'sonarqube'],
};

export async function runCrew(config: CrewConfig, tools: CrewTools, acquired?: RunLease): Promise<CrewRunResult> {
  const lease = acquired ?? RunLease.acquire(path.join(config.stateDir, 'controller.lease'), `${config.runId}:${process.pid}`, config.leaseMs, config.now);
  try {
    lease.verify(config.stateDir);
    return await runLeasedCrew(config, tools, lease);
  } finally {
    if (!acquired) lease.release();
  }
}

async function runLeasedCrew(config: CrewConfig, tools: CrewTools, lease: RunLease): Promise<CrewRunResult> {
  const now = config.now ?? Date.now;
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
  const pauses = new PauseStore(config.stateDir);
  const pause = (role: Role, jobId: string, error: ServiceLimitError) => {
    const { service, notBefore, reason } = pauses.pause(error, now());
    log.write(role, jobId, 'paused', `${service} limited, not before ${new Date(notBefore).toISOString()}: ${reason}`);
  };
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
      return scout.handle(message, { ...context, tools: tools.scout, runId: config.runId, maxJobs: config.maxJobs, note });
    }
    if (role === 'fixer') return fixer.handle(message, { ...context, tools: tools.fixer });
    if (role === 'verifier') return verifier.handle(message, { ...context, tools: tools.verifier });
    return publisher.handle(message, { ...context, tools: tools.publisher, waits });
  };

  const guarded = async <T>(role: CrewRole, jobId: string, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ServiceLimitError) throw error;
      throw new StepFailure(role, jobId, error instanceof Error ? error.message : String(error));
    }
  };

  const rechecks = new publisher.WaitStore(file('sonar-rechecks.json'));
  const watcher = new Watcher(config.watch ?? { untilDeadline: false, intervalMs: 0 }, {
    runId: config.runId,
    scheduleFile: file('watch-schedule.json'),
    stateDir: config.stateDir,
    now,
    send: (out) => send('watcher', out),
    waits,
    rechecks,
    note: (jobId, what, text) => log.write('watcher', jobId, what, text),
  });

  const step = async (ctx: StepContext): Promise<boolean | 'waiting'> => {
    await watcher.onSchedule();
    const context: RoleContext = { journal, budget, now, signal: ctx.signal };
    const due = waits.due(now());
    if (due && !pauses.blocked(NEEDS.publisher, now())) {
      try {
        await watcher.time('repair', () => guarded('publisher', due.message.jobId, async () =>
          publisher.poll(due, {
            ...context, tools: tools.publisher, waits, rechecks, policy, allowPromoteReady: config.allowPromoteReady,
            send: (out) => send('publisher', out),
          }),
        ));
      } catch (error) {
        if (!(error instanceof ServiceLimitError)) throw error;
        pause('publisher', due.message.jobId, error);
        // Paused time is not time SonarQube had, so it does not count against the wait limit.
        waits.set(due.message.jobId, { ...due, firstPollAt: due.firstPollAt + error.waitMs, nextPollAt: now() + error.waitMs });
      }
      return true;
    }
    for (const role of ORDER) {
      if (role === 'fixer' && (!ctx.acceptNewFixerJobs || budget.mustWait())) continue;
      if (pauses.blocked(NEEDS[role], now())) continue;
      const claim = await mailbox.claimNext(role, config.claimLeaseMs, new Date(now()).toISOString());
      if (!claim) continue;
      const stopRenewing = mailbox.keepAlive(claim.deliveryId, config.claimLeaseMs);
      try {
        const work = () =>
          guarded(role, claim.message.jobId, async () => {
            await send(role, await dispatch(role, claim.message, context));
            await mailbox.ack(claim.deliveryId, role);
          });
        await watcher.time('repair', work);
      } catch (error) {
        if (!(error instanceof ServiceLimitError)) throw error;
        pause(role, claim.message.jobId, error);
        await mailbox.giveBack(claim, role, `${error.service} limit`);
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
    // No job is ready, so the Watcher gets the time: one step, then the queue is looked at again.
    if (await watcher.background()) return true;
    if (!pending && Object.keys(waits.all()).length === 0 && !config.watch?.untilDeadline) return false;
    await ctx.sleep(config.idleMs ?? 2_000);
    return 'waiting';
  };

  const result = await runController(
    { ...config, owner: lease.owner, log },
    {
      onStart: () => send('controller', [
        { to: 'scout', message: { kind: 'tick', jobId: config.runId, attempt: 1, reason: 'run start' }, why: 'run start' },
      ]),
      step,
      trackIdle: (wait) => watcher.time('idle', wait),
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
        await watcher.sendDriftAlarms();
        watcher.finish();
        const outcomes = (await mailbox.deliveries())
          .filter((d) => d.message.to.id === 'reporter' || d.message.to.id === 'watcher')
          .map((d) => `- ${String(d.message.content)}${/"draft":true/.test(String(d.message.content)) ? ' (ready for review, left as draft)' : ''}`);
        const waiting = Object.entries(waits.all()).map(([jobId, w]) => `- ${jobId}: PR #${w.pr} still waiting for SonarQube`);
        fs.writeFileSync(reportPath, [
          `# Crew run ${config.runId}`,
          `ended: ${reason}`,
          ...pauses.history().map((p) => `- ${p.service} paused until ${new Date(p.notBefore).toISOString()}: ${p.reason}`),
          ...outcomes,
          ...waiting,
          '',
        ].join('\n'));
      },
    },
    lease,
  );
  return { ...result, reportPath, logPath: log.logPath };
}
