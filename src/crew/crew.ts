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
import { validateMessage, type CrewMessage } from './messages.js';
import * as fixer from './roles/fixer.js';
import * as publisher from './roles/publisher.js';
import { crewReportPaths, writeCrewReports } from './roles/reporter.js';
import type { Outgoing, RoleContext } from './roles/role.js';
import * as scout from './roles/scout.js';
import * as verifier from './roles/verifier.js';
import { Watcher, type WatchConfig } from './roles/watcher.js';
import { RunLog } from './runlog.js';
import { Turns } from './turns.js';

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
  readonly morningHtmlPath: string;
  readonly morningJsonPath: string;
  readonly logPath: string;
  readonly exportedPaths?: readonly string[];
}

type Role = 'scout' | 'fixer' | 'verifier' | 'publisher';
const REPAIR_ROLES = ['publisher', 'verifier', 'fixer'] as const;
const ORDER: readonly Role[] = [...REPAIR_ROLES, 'scout'];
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
  const log = new RunLog(file('runs'), config.runId, () => new Date(now()));
  const mailbox = await CrewMailbox.open(file('mailbox.json'), config.runId);
  const journal = CrewJournal.open(file('journal.json'));
  await journal.recoverClaims();
  const recovery = await mailbox.recoverClaims();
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
  const send = async (from: CrewRole, out: readonly Outgoing[]): Promise<void> => {
    for (const { to, message, why } of out) {
      const { created } = await mailbox.send(from, to, message, why);
      const commit = message.commit ? ` ${message.commit.slice(0, 10)}` : '';
      if (created) log.write(from, message.jobId, 'handoff', `${from} -> ${to}: ${message.kind}${commit} because ${why}`);
    }
  };

  const dispatch = (role: Role, message: CrewMessage, context: RoleContext, report: (summary: string) => void, replayOnly: boolean): Promise<Outgoing[]> => {
    if (role === 'scout') {
      const note = (jobId: string, text: string) => log.write('scout', jobId, 'skipped', text);
      return scout.handle(message, { ...context, tools: tools.scout, runId: config.runId, maxJobs: config.maxJobs, note, report });
    }
    if (role === 'fixer') return fixer.handle(message, { ...context, tools: tools.fixer, replayOnly });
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
    journal,
    tickPending: (ticks) => mailbox.pending(ticks ? 'watcher' : 'controller', 'scout', {
      kind: 'tick', jobId: ticks ? `${config.runId}-watch-${ticks}` : config.runId, attempt: 1, reason: 'refresh',
    }),
    waits,
    rechecks,
    note: (jobId, what, text) => log.write('watcher', jobId, what, text),
  });

  const poll = async (context: RoleContext): Promise<boolean> => {
    context.signal.throwIfAborted();
    const due = waits.due(now());
    if (!due || pauses.blocked(NEEDS.publisher, now())) return false;
    try {
      await watcher.time('repair', () => guarded('publisher', due.message.jobId, () =>
        log.measure('publisher', due.message.jobId, `SonarQube poll for PR #${due.pr}`, async (report) => {
          report(await publisher.poll(due, {
            ...context, tools: tools.publisher, waits, rechecks, policy, allowPromoteReady: config.allowPromoteReady,
            send: (out) => send('publisher', out),
          }));
        }),
      ));
    } catch (error) {
      context.signal.throwIfAborted();
      if (!(error instanceof ServiceLimitError)) throw error;
      pause('publisher', due.message.jobId, error);
      // Paused time is not time SonarQube had, so it does not count against the wait limit.
      waits.set(due.message.jobId, { ...due, firstPollAt: due.firstPollAt + error.waitMs, nextPollAt: now() + error.waitMs });
    }
    return true;
  };

  const deliver = async (role: Role, context: RoleContext, acceptNewFixerJobs: boolean, threadId?: string): Promise<boolean> => {
    context.signal.throwIfAborted();
    let replayOnly = false;
    if (role === 'fixer' && (!acceptNewFixerJobs || budget.mustWait() || pauses.blocked(NEEDS.fixer, now()))) {
      // Pacing/grace constrain paid launches, not handing off a commit made before the kill.
      if (!threadId) return false;
      const interrupted = recovery.find((d) => d.threadId === threadId);
      if (!interrupted) return false;
      const { jobId, attempt } = validateMessage(interrupted.message.content);
      if (await journal.result(jobId, `fix-a${attempt}`) === undefined && !await tools.fixer.findCommit(jobId, attempt)) return false;
      replayOnly = true;
    }
    if (!replayOnly && pauses.blocked(NEEDS[role], now())) return false;
    const claim = await mailbox.claimNext(role, config.claimLeaseMs, new Date(now()).toISOString(), threadId);
    if (!claim) return false;
    context.signal.throwIfAborted();
    const stopRenewing = mailbox.keepAlive(claim.deliveryId, config.claimLeaseMs);
    context.signal.addEventListener('abort', stopRenewing, { once: true });
    try {
      const { message } = claim;
      const label = message.kind === 'tick' ? `Scout tick (${message.reason})`
        : message.kind === 'flaky_detected' ? `Flaky diagnosis for ${message.detection.suiteFile}` : message.kind;
      const work = () => guarded(role, message.jobId, () => log.measure(role, message.jobId, label, async (report) => {
        const out = await dispatch(role, message, context, report, replayOnly);
        context.signal.throwIfAborted();
        await send(role, out);
        context.signal.throwIfAborted();
        await mailbox.ack(claim.deliveryId, role);
        if (role !== 'scout') report(out.map(({ message, why }) => `${message.kind}: ${why}`).join('; ') || 'no handoff needed');
      }));
      await watcher.time(message.kind === 'flaky_detected' ? 'flaky' : 'repair', work);
    } catch (error) {
      context.signal.throwIfAborted();
      if (!(error instanceof ServiceLimitError)) throw error;
      pause(role, claim.message.jobId, error);
      await mailbox.giveBack(claim, role, `${error.service} limit`);
    } finally {
      stopRenewing();
      context.signal.removeEventListener('abort', stopRenewing);
    }
    return true;
  };

  const turns = new Turns();
  const foreground = new Turns();
  const step = async (ctx: StepContext): Promise<boolean | 'waiting'> => {
    const context: RoleContext = { journal, budget, now, signal: ctx.signal };
    const interrupted = recovery[0];
    if (interrupted) {
      const role = interrupted.message.to.id as Role;
      if (!await deliver(role, context, ctx.acceptNewFixerJobs, interrupted.threadId)) {
        // An invalid delivery may have been closed rather than dispatched.
        if ((await mailbox.deliveries()).some((d) => d.id === interrupted.id && d.status === 'queued')) {
          await ctx.sleep(config.idleMs ?? 2_000);
          return 'waiting';
        }
      }
      recovery.shift();
      return true;
    }
    await watcher.onSchedule(); // only queues/coalesces work; cannot take a worker turn
    const ready = (role: Role) => () => deliver(role, context, ctx.acceptNewFixerJobs);
    if (await turns.run([
      () => foreground.run([() => poll(context), ...ORDER.map(ready)]),
      () => guarded('watcher', '-', () => watcher.background(ctx.signal)),
    ])) return true;
    // Waits and lapsing claims are still work to come, so an idle-stopping run must not end on them.
    const pending = (await mailbox.deliveries()).some(
      (d) => (d.status === 'queued' || d.status === 'claimed') && ORDER.includes(d.message.to.id as Role) &&
        (d.message.to.id !== 'fixer' || ctx.acceptNewFixerJobs),
    );
    if (!pending && Object.keys(waits.all()).length === 0 && !config.watch?.untilDeadline) return false;
    await ctx.sleep(config.idleMs ?? 2_000);
    return 'waiting';
  };

  const result = await runController(
    { ...config, owner: lease.owner, log },
    {
      async onStart() {
        const records = await journal.records();
        for (const delivery of recovery) {
          let message: CrewMessage;
          try { message = validateMessage(delivery.message.content); } catch { continue; }
          const done = records.filter((r) => r.jobId === message.jobId && r.status === 'succeeded')
            .sort((a, b) => a.at.localeCompare(b.at));
          log.write(delivery.message.to.id, message.jobId, 'resuming',
            `last finished: ${done.at(-1)?.stepId ?? 'none'}; skip recorded results (${done.map((r) => r.stepId).join(', ') || 'none'}); resume ${message.kind}, rerun unfinished steps only`);
        }
        await send('controller', [
          { to: 'scout', message: { kind: 'tick', jobId: config.runId, attempt: 1, reason: 'run start' }, why: 'run start' },
        ]);
      },
      step,
      trackIdle: (wait) => watcher.time('idle', wait),
      async onStop(reason) {
        if (reason !== 'lease_lost' && lease.held()) await mailbox.recoverClaims(reason);
      },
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
        const endedAtMs = now();
        await mailbox.escalateDeadLetters();
        await watcher.sendDriftAlarms();
        watcher.finish();
        await writeCrewReports({
          stateDir: config.stateDir, runId: config.runId, startedAtMs, deadlineMs: config.deadlineMs, ended: reason, endedAtMs,
          capUsd: config.nightCapUsd, mailbox, journal, budget, pauses, waits,
        });
      },
    },
    lease,
  );
  return { ...result, ...crewReportPaths(config.stateDir), logPath: log.logPath };
}
