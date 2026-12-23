/**
 * Watcher: the night's background work. On Omega's durable schedule it asks Scout for more work and puts PRs that
 * SonarQube had not analysed back in line; between jobs it fetches upstream, runs one drift step or one flaky round,
 * and tells Reporter about a PR that upstream broke. It changes no code and no PR.
 */
import fs from 'node:fs';
import { planOmegaDurableTaskSchedule } from '@future-agi/omega-core';
import { addWatchTime, readWatchState, resumeWatchState, writeWatchState, type ShiftExtras, type WatchStateFile } from '../../watch-shift.js';
import { activateRechecks, type WaitStore } from './publisher.js';
import type { Outgoing } from './role.js';
import type { CrewJournal } from '../journal.js';
import { FLAKY_DIAGNOSIS_STEP } from './scout.js';
import { Turns } from '../turns.js';

export type WatchExtras = Pick<
  ShiftExtras,
  'initDrift' | 'driftOutcomes' | 'fetchDue' | 'fetchAgain' | 'driftStep' | 'flakyRoundAvailable' | 'flakyRound' | 'track' | 'logAccounting'
> & Partial<Pick<ShiftExtras, 'nextFlakyHandoff' | 'markFlakyHandedOff'>>;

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
  readonly journal: CrewJournal;
  readonly tickPending: (ticks: number) => Promise<boolean>;
  readonly waits: WaitStore;
  readonly rechecks: WaitStore;
  readonly note: (jobId: string, what: string, text: string) => void;
}

export class Watcher {
  private readonly extras: WatchExtras | undefined;
  private readonly delivered = new Set<string>();
  private driftStarted = false;
  private readonly turns = new Turns();
  private accounting: WatchStateFile | undefined;
  private readonly activeTimers = new Set<() => void>();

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
      this.accounting = resumeWatchState(prior, context.runId, context.now());
      writeWatchState(context.stateDir, this.accounting);
    }
  }

  private onEvent(event: Record<string, unknown>): void {
    const { event: name, ...rest } = event;
    this.context.note('-', String(name), typeof rest.detail === 'string' ? rest.detail : JSON.stringify(rest));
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
    // Coalesce missed ticks; a slow or service-blocked Scout needs one pending refresh, not a backlog.
    if (await this.context.tickPending(last.ticks)) return save(last.ticks);
    // Sent before saving: a kill in between sends the same id again, which the mailbox drops.
    const jobId = `${runId}-watch-${ticks}`;
    await this.context.send([{ to: 'scout', message: { kind: 'tick', jobId, attempt: 1, reason: 'schedule' }, why: 'schedule' }]);
    save(ticks);
  }

  private async handOffFlaky(): Promise<boolean> {
    const ready = this.extras?.nextFlakyHandoff?.();
    if (!ready) return false;
    const { id, detection } = ready;
    if (!await this.context.journal.result(id, FLAKY_DIAGNOSIS_STEP)) {
      await this.context.send([{ to: 'scout',
        message: { kind: 'flaky_detected', jobId: id, attempt: 1, commit: detection.baseCommit, detection },
        why: `${detection.suiteFile} failed ${detection.failedRuns}/${detection.runs} times in ${detection.tz}`,
      }]);
    }
    // Persist after enqueue: on a kill in between, the same mailbox delivery ID is reused.
    this.extras?.markFlakyHandedOff?.(id);
    return true;
  }

  /** One drift step or flaky round. False when there was nothing to do. */
  async background(signal?: AbortSignal): Promise<boolean> {
    const extras = this.extras;
    if (!extras || signal?.aborted) return false;
    return this.turns.run([
      async () => {
        if (!this.driftStarted) {
          this.driftStarted = true;
          await extras.initDrift(signal);
          return true;
        }
        if (!extras.fetchDue()) return false;
        await extras.fetchAgain(signal);
        return true;
      },
      async () => {
        const worked = await extras.driftStep(signal);
        signal?.throwIfAborted();
        await this.sendDriftAlarms();
        return worked;
      },
      async () => {
        if (await this.handOffFlaky()) return true;
        return extras.flakyRoundAvailable() && await extras.flakyRound(signal);
      },
    ]);
  }

  /** Counts work separately from idle waiting, including flaky diagnosis performed by Scout. */
  async time<T>(bucket: 'repair' | 'flaky' | 'idle', work: () => Promise<T>): Promise<T> {
    if (this.extras) return this.extras.track(bucket, work);
    const { now, stateDir } = this.context;
    const started = now();
    const close = () => {
      if (!this.activeTimers.delete(close) || !this.accounting) return;
      const at = now();
      this.accounting = { ...addWatchTime(this.accounting, bucket, at - started), updatedAt: new Date(at).toISOString() };
      writeWatchState(stateDir, this.accounting);
    };
    this.activeTimers.add(close);
    try {
      return await work();
    } finally {
      close();
    }
  }

  finish(): void {
    for (const close of this.activeTimers) close();
    if (this.extras) this.extras.logAccounting();
    else this.context.note('-', 'time_accounting', JSON.stringify(this.accounting?.accounting));
  }
}
