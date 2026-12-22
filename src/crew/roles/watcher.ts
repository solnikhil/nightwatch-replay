/**
 * Watcher: the night's background work. On Omega's durable schedule it asks Scout for more work and puts PRs that
 * SonarQube had not analysed back in line; between jobs it fetches upstream, runs one drift step or one flaky round,
 * and tells Reporter about a PR that upstream broke. It changes no code and no PR.
 */
import fs from 'node:fs';
import { planOmegaDurableTaskSchedule } from '@future-agi/omega-core';
import { addWatchTime, emptyWatchState, readWatchState, writeWatchState, type ShiftExtras, type WatchStateFile } from '../../watch-shift.js';
import { activateRechecks, type WaitStore } from './publisher.js';
import type { Outgoing } from './role.js';

export type WatchExtras = Pick<
  ShiftExtras,
  'initDrift' | 'driftOutcomes' | 'fetchDue' | 'fetchAgain' | 'driftStep' | 'flakyRoundAvailable' | 'flakyRound' | 'track' | 'logAccounting'
>;

export interface WatchHooks {
  readonly log: (event: Record<string, unknown>) => void;
  readonly heartbeat: (detail: string) => void;
}

export interface WatchConfig {
  /** Keep running until the deadline instead of stopping when there is no work. */
  readonly untilDeadline: boolean;
  readonly intervalMs: number;
  /** Drift lane and flaky rounds; absent when neither is configured. */
  readonly extras?: (hooks: WatchHooks) => WatchExtras;
}

export interface WatcherContext {
  readonly runId: string;
  readonly scheduleFile: string;
  readonly stateDir: string;
  readonly now: () => number;
  readonly send: (out: readonly Outgoing[]) => Promise<void>;
  readonly waits: WaitStore;
  readonly rechecks: WaitStore;
  readonly note: (jobId: string, what: string, text: string) => void;
}

export class Watcher {
  private readonly extras: WatchExtras | undefined;
  private readonly delivered = new Set<string>();
  private driftStarted = false;
  private accounting: WatchStateFile | undefined;

  constructor(
    private readonly config: WatchConfig,
    private readonly context: WatcherContext,
  ) {
    this.extras = config.extras?.({
      log: (event) => this.onEvent(event),
      heartbeat: (detail) => context.note('-', 'heartbeat', detail),
    });
    if (!this.extras) {
      const prior = readWatchState(context.stateDir);
      this.accounting = prior?.shiftId === context.runId ? prior : emptyWatchState(context.runId, context.now());
      writeWatchState(context.stateDir, this.accounting);
    }
  }

  private onEvent(event: Record<string, unknown>): void {
    const { event: name, ...rest } = event;
    this.context.note('-', String(name), JSON.stringify(rest));
  }

  async sendDriftAlarms(): Promise<void> {
    for (const row of this.extras?.driftOutcomes() ?? []) {
      const { prId, prHead, upstreamCommit: commit, outcome } = row;
      if (outcome !== 'broken' && outcome !== 'conflict' && outcome !== 'obsolete') continue;
      const jobId = `drift:${JSON.stringify([prId, prHead, commit])}`;
      if (this.delivered.has(jobId)) continue;
      const reason = `drift: ${prId} is ${outcome} at upstream ${commit.slice(0, 12)}`;
      await this.context.send([{ to: 'reporter', message: { kind: 'needs_human', jobId, attempt: 1, commit, reason }, why: reason }]);
      this.delivered.add(jobId);
    }
  }

  /** The scheduled part. Cheap when nothing is due, so the loop calls it on every step. */
  async onSchedule(): Promise<void> {
    if (!this.config.untilDeadline) return;
    const { scheduleFile, runId, now, waits, rechecks } = this.context;
    const stored = fs.existsSync(scheduleFile)
      ? (JSON.parse(fs.readFileSync(scheduleFile, 'utf8')) as { runId: string; lastRunAt: string; ticks: number })
      : undefined;
    // The run has just asked Scout itself, so the first tick is one interval after the start.
    const last = stored?.runId === runId ? stored : undefined;
    const save = (ticks: number): void => {
      fs.writeFileSync(`${scheduleFile}.tmp`, JSON.stringify({ runId, lastRunAt: new Date(now()).toISOString(), ticks }));
      fs.renameSync(`${scheduleFile}.tmp`, scheduleFile);
    };
    if (!last) return save(0);
    const plan = planOmegaDurableTaskSchedule({
      schedule: { scheduleId: 'crew-watch', taskId: 'crew-watch', cadence: 'interval', intervalMs: this.config.intervalMs },
      lastRunAt: last.lastRunAt,
      now: new Date(now()).toISOString(),
    });
    if (!plan.due) return;
    const ticks = last.ticks + 1;
    for (const wait of activateRechecks(waits, rechecks, now())) {
      this.context.note(wait.message.jobId, 'recheck', `PR #${wait.pr} asked about SonarQube again`);
    }
    // Sent before saving: a kill in between sends the same id again, which the mailbox drops.
    const jobId = `${runId}-watch-${ticks}`;
    await this.context.send([{ to: 'scout', message: { kind: 'tick', jobId, attempt: 1, reason: 'schedule' }, why: 'schedule' }]);
    save(ticks);
  }

  /** One drift step or flaky round. False when there was nothing to do. */
  async background(): Promise<boolean> {
    const extras = this.extras;
    if (!extras) return false;
    if (!this.driftStarted) {
      this.driftStarted = true;
      await extras.initDrift();
    }
    if (extras.fetchDue()) await extras.fetchAgain();
    let worked = await extras.driftStep();
    await this.sendDriftAlarms();
    if (!worked && extras.flakyRoundAvailable()) worked = await extras.flakyRound();
    return worked;
  }

  /** Counts `work` as repair time, or as idle time when it is only waiting. */
  async time<T>(bucket: 'repair' | 'idle', work: () => Promise<T>): Promise<T> {
    if (this.extras) return this.extras.track(bucket, work);
    const { now, stateDir } = this.context;
    const started = now();
    try {
      return await work();
    } finally {
      if (this.accounting) {
        const at = now();
        this.accounting = { ...addWatchTime(this.accounting, bucket, at - started), updatedAt: new Date(at).toISOString() };
        writeWatchState(stateDir, this.accounting);
      }
    }
  }

  finish(): void {
    if (this.extras) this.extras.logAccounting();
    else this.context.note('-', 'time_accounting', JSON.stringify(this.accounting?.accounting));
  }
}
