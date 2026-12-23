import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureBareMirror,
  fetchUpstreamHead,
  loadDriftSubjects,
  prepareDriftSubjects,
  type DriftFetchFn,
} from './drift-command.js';
import { DriftStepper } from './drift-lane.js';
import { resolveExecutable } from './executable-resolver.js';
import {
  DEFAULT_FLAKY_DETECTION_RUNS,
  DEFAULT_FLAKY_TZ_VARIANTS,
  DEFAULT_FLAKY_STATISTICAL_RULE,
  classifyFlakyCounts,
  computeWilsonCi95,
  runSingleIsolatedSuiteTrial,
  type SingleSuiteRunOptions,
} from './lane-b-flaky-test.js';
import type { NightwatchLedgerStore } from './ledger-store.js';
import type { FlakyDetectionResult, FlakyRerunTrial } from './types.js';
import { ProcessTreeRegistry } from './win-process-tree.js';

/** Where the shift's time went. Idle waiting is never work. */
export type TimeBucket = 'repair' | 'drift' | 'flaky' | 'idle';

export interface TimeAccounting {
  readonly repairMs: number;
  readonly driftMs: number;
  readonly flakyMs: number;
  readonly idleMs: number;
}

/** Cumulative flaky counts for one suite at one commit in one timezone. Never mixed across keys. */
export interface FlakyCount {
  readonly suite: string;
  readonly commit: string;
  readonly tz: string;
  readonly runs: number;
  readonly failures: number;
  readonly rounds: number;
  /** One real failure for diagnosis; cumulative counts are the statistical authority. */
  readonly firstFailure?: FlakyRerunTrial;
}

export interface WatchStateFile {
  readonly shiftId: string;
  readonly accounting: TimeAccounting;
  readonly flaky: Readonly<Record<string, FlakyCount>>;
  /** Round ids already added to the counts; a round is never counted twice. */
  readonly doneRounds: readonly string[];
  readonly nextRound: number;
  /** Deliveries made in this mailbox session. A different shift checks Scout's durable journal. */
  readonly flakyHandedOff?: readonly string[];
  readonly drift: {
    /** Upstream head when the shift first fetched; commits reachable from it are backlog. */
    readonly initialUpstreamHead: string | null;
    readonly backlogSteps: number;
    readonly arrivedSteps: number;
    readonly fetches: number;
    readonly fetchFailures: number;
    readonly lastFetchAt: string | null;
    readonly lastError: string | null;
  };
  readonly updatedAt: string;
}

export const WATCH_STATE_FILE = 'watch-state.json';
export const DEFAULT_WATCH_INTERVAL_MIN = 15;
export const DEFAULT_WATCH_ROUND_RUNS = 5;

export function emptyWatchState(shiftId: string, nowMs: number): WatchStateFile {
  return {
    shiftId,
    accounting: { repairMs: 0, driftMs: 0, flakyMs: 0, idleMs: 0 },
    flaky: {},
    doneRounds: [],
    nextRound: 1,
    drift: {
      initialUpstreamHead: null,
      backlogSteps: 0,
      arrivedSteps: 0,
      fetches: 0,
      fetchFailures: 0,
      lastFetchAt: null,
      lastError: null,
    },
    updatedAt: new Date(nowMs).toISOString(),
  };
}

export function readWatchState(stateDir: string): WatchStateFile | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, WATCH_STATE_FILE), 'utf8')) as WatchStateFile;
    return raw && typeof raw.shiftId === 'string' && raw.accounting && raw.flaky ? raw : null;
  } catch {
    return null;
  }
}

/** Atomic write: the file is either the old state or the new one, never half of each. */
export function writeWatchState(stateDir: string, state: WatchStateFile): void {
  const file = path.join(stateDir, WATCH_STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

export function addWatchTime(state: WatchStateFile, bucket: TimeBucket, elapsedMs: number): WatchStateFile {
  const key = `${bucket}Ms` as const;
  return { ...state, accounting: { ...state.accounting, [key]: state.accounting[key] + Math.max(0, Math.round(elapsedMs)) } };
}

export const flakyHandoffId = (suite: string, commit: string): string => `flaky-suite:${JSON.stringify([suite, commit])}`;

export function flakyKey(suite: string, commit: string, tz: string): string {
  return `${suite}|${commit}|${tz}`;
}

/** Keep measurements across shifts, but reset the shift's clock and drift accounting. */
export function resumeWatchState(prior: WatchStateFile | null, shiftId: string, nowMs: number): WatchStateFile {
  if (prior?.shiftId === shiftId) return prior;
  const fresh = emptyWatchState(shiftId, nowMs);
  return prior ? { ...fresh, flaky: prior.flaky } : fresh;
}

/** Adds one finished round to the counts, once. Returns the same state when the round was already counted. */
export function applyFlakyRound(
  state: WatchStateFile,
  round: Omit<FlakyCount, 'rounds'> & { readonly id: string },
): WatchStateFile {
  if (state.doneRounds.includes(round.id)) return state;
  const key = flakyKey(round.suite, round.commit, round.tz);
  const prev = state.flaky[key] ?? { suite: round.suite, commit: round.commit, tz: round.tz, runs: 0, failures: 0, rounds: 0 };
  return {
    ...state,
    flaky: {
      ...state.flaky,
      [key]: {
        ...prev, runs: prev.runs + round.runs, failures: prev.failures + round.failures, rounds: prev.rounds + 1,
        ...(!prev.firstFailure && round.firstFailure
          ? { firstFailure: { ...round.firstFailure, runIndex: prev.runs + round.firstFailure.runIndex } }
          : {}),
      },
    },
    doneRounds: [...state.doneRounds, round.id],
    nextRound: state.nextRound + 1,
  };
}

/** Cumulative result for one key, with the interval recomputed from all of its runs. */
export function summarizeFlakyCount(c: FlakyCount): FlakyCount & {
  readonly flakeRate: number;
  readonly wilsonCi95: readonly [number, number];
  readonly classification: string;
} {
  return {
    ...c,
    flakeRate: c.runs > 0 ? Number((c.failures / c.runs).toFixed(4)) : 0,
    wilsonCi95: computeWilsonCi95(c.failures, c.runs),
    classification: classifyFlakyCounts(c.runs - c.failures, c.failures),
  };
}

/** Rotates through suite and timezone: the pair with the fewest runs at this commit goes next. */
export function pickFlakyTarget(params: {
  readonly state: WatchStateFile;
  readonly suites: readonly string[];
  readonly tzs: readonly string[];
  readonly commit: string;
  readonly limit?: number;
}): { readonly suite: string; readonly tz: string; readonly runs: number } | null {
  let best: { suite: string; tz: string; runs: number } | null = null;
  for (const suite of params.suites) {
    for (const tz of params.tzs) {
      const runs = params.state.flaky[flakyKey(suite, params.commit, tz)]?.runs ?? 0;
      if (runs < (params.limit ?? Infinity) && (!best || runs < best.runs)) best = { suite, tz, runs };
    }
  }
  return best;
}

export interface ShiftExtrasOptions {
  readonly stateDir: string;
  readonly repoRoot: string;
  readonly shiftId: string;
  readonly ledger: NightwatchLedgerStore;
  readonly now: () => number;
  readonly deadlineMs: number;
  readonly log: (event: Record<string, unknown>) => void;
  /** Drift lane: all three of receipts, url and ref are needed. */
  readonly receiptDirs?: readonly string[];
  readonly upstreamUrl?: string;
  readonly upstreamRef?: string;
  readonly fetch?: DriftFetchFn;
  readonly watch?: boolean;
  readonly watchIntervalMin?: number;
  readonly watchRoundRuns?: number;
  readonly flakyRuns?: number;
  readonly flakySuites?: readonly string[];
  readonly flakyTzVariants?: readonly string[];
  readonly trialRunner?: (opts: SingleSuiteRunOptions) => Promise<Omit<FlakyRerunTrial, 'runIndex'>>;
  readonly currentCommit: () => string;
  readonly shouldStop: () => boolean;
  /** Called every `heartbeatIntervalMs` while a long step runs, with a detail naming it. */
  readonly heartbeat?: (detail: string) => void;
  readonly heartbeatIntervalMs?: number;
}

function gitHeadsAncestor(gitDir: string, commit: string, head: string): boolean {
  try {
    execFileSync(resolveExecutable('git'), ['--git-dir', gitDir, 'merge-base', '--is-ancestor', commit, head], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Drift lane, watch mode, time accounting and their crash-safe state for one shift. The shift loop
 * calls into this; nothing here spends Tirion budget.
 */
export class ShiftExtras {
  readonly driftEnabled: boolean;
  readonly watchEnabled: boolean;
  private state: WatchStateFile;
  private stepper: DriftStepper | null = null;
  private driftGitDir: string;
  private lastFetchMs: number | null = null;
  private cachedPending: string[] | null = null;
  private lastSyncKey = '';
  /** Steps that errored this process lifetime; skipped so a broken step cannot spin the loop. */
  private readonly failedSteps = new Set<string>();
  private readonly intervalMs: number;
  private readonly roundRuns: number;
  private readonly flakyRuns: number;

  constructor(private readonly o: ShiftExtrasOptions) {
    this.driftEnabled = Boolean(o.receiptDirs && o.receiptDirs.length > 0 && o.upstreamUrl && o.upstreamRef);
    this.watchEnabled = o.watch === true;
    this.intervalMs = Math.max(1, (o.watchIntervalMin ?? DEFAULT_WATCH_INTERVAL_MIN) * 60_000);
    this.roundRuns = Math.max(1, Math.floor(o.watchRoundRuns ?? DEFAULT_WATCH_ROUND_RUNS));
    this.flakyRuns = Math.max(1, Math.floor(o.flakyRuns ?? DEFAULT_FLAKY_DETECTION_RUNS));
    this.driftGitDir = path.join(o.stateDir, 'drift', 'mirror.git');
    this.state = resumeWatchState(readWatchState(o.stateDir), o.shiftId, o.now());
    this.save();
  }

  get snapshot(): WatchStateFile {
    return this.state;
  }

  get accounting(): TimeAccounting {
    return this.state.accounting;
  }

  private save(): void {
    this.state = { ...this.state, updatedAt: new Date(this.o.now()).toISOString() };
    writeWatchState(this.o.stateDir, this.state);
  }

  private readonly activeTimers = new Set<() => void>();

  /** Runs `fn` and adds its elapsed time to one bucket; the total is persisted even when `fn` throws. */
  async track<T>(bucket: TimeBucket, fn: () => Promise<T>): Promise<T> {
    const start = this.o.now();
    const close = () => {
      if (this.activeTimers.delete(close)) this.addTime(bucket, this.o.now() - start);
    };
    this.activeTimers.add(close);
    try {
      return await fn();
    } finally {
      close();
    }
  }

  /** Runs `fn` while emitting periodic heartbeats naming `detail`; the timer stops on every exit path. */
  async beating<T>(detail: string, fn: () => Promise<T>): Promise<T> {
    const hb = this.o.heartbeat;
    if (!hb) return fn();
    const timer = setInterval(() => {
      try {
        hb(detail);
      } catch {
        // best-effort
      }
    }, Math.max(1, this.o.heartbeatIntervalMs ?? 15_000));
    timer.unref?.();
    try {
      return await fn();
    } finally {
      clearInterval(timer);
    }
  }

  private async progress<T>(bucket: 'drift' | 'flaky', label: string, work: (report: (result: string) => void) => Promise<T>): Promise<T> {
    const start = this.o.now();
    let summary = 'completed';
    this.o.log({ event: 'step_start', detail: label });
    try {
      return await this.track(bucket, () => this.beating(label, () => work((result) => { summary = result; })));
    } catch (err) {
      summary = `failed: ${errText(err)}`;
      throw err;
    } finally {
      this.o.log({ event: 'step_end', detail: `${label} (${Math.max(0, this.o.now() - start)} ms): ${summary}` });
    }
  }

  addTime(bucket: TimeBucket, ms: number): void {
    this.state = addWatchTime(this.state, bucket, ms);
    this.save();
  }

  // ---- drift ----

  /** Loads receipts, prepares the mirror and fetches upstream once. A failure disables nothing permanently. */
  async initDrift(signal?: AbortSignal): Promise<void> {
    if (!this.driftEnabled) return;
    await this.progress('drift', 'Drift: initial upstream fetch', async (report) => {
      try {
        ensureBareMirror(this.driftGitDir);
        const head = await this.fetchUpstream('initial', signal);
        if (head === null) return report(`fetch failed: ${this.state.drift.lastError}`);
        this.stepper = new DriftStepper({
          env: { gitDir: this.driftGitDir, repoRoot: this.o.repoRoot },
          ledger: this.o.ledger,
          upstreamRef: 'refs/nightwatch/upstream',
        });
        await this.syncPrs(true, signal);
        report(`upstream ${head.slice(0, 12)}; ${this.stepper.subjectCount} PR(s) to watch`);
      } catch (err) {
        if (signal?.aborted) return report('interrupted; upstream initialization remains pending');
        this.o.log({ event: 'drift_init_failed', error: errText(err) });
        report(`initialization failed: ${errText(err)}`);
      }
    });
  }

  private async fetchUpstream(why: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const head = await fetchUpstreamHead({
        gitDir: this.driftGitDir,
        upstreamUrl: this.o.upstreamUrl!,
        upstreamRef: this.o.upstreamRef!,
        fetch: this.o.fetch,
        signal,
      });
      signal?.throwIfAborted();
      this.lastFetchMs = this.o.now();
      this.state = {
        ...this.state,
        drift: {
          ...this.state.drift,
          initialUpstreamHead: this.state.drift.initialUpstreamHead ?? head,
          fetches: this.state.drift.fetches + 1,
          lastFetchAt: new Date(this.o.now()).toISOString(),
          lastError: null,
        },
      };
      this.save();
      this.o.log({ event: 'upstream_fetched', why, head });
      return head;
    } catch (err) {
      signal?.throwIfAborted();
      this.lastFetchMs = this.o.now();
      this.state = {
        ...this.state,
        drift: { ...this.state.drift, fetchFailures: this.state.drift.fetchFailures + 1, lastError: errText(err) },
      };
      this.save();
      this.o.log({ event: 'upstream_fetch_failed', why, error: errText(err), retryInMs: this.intervalMs });
      return null;
    }
  }

  /** Loads PRs from the receipt directories and from this shift's own state, so new PRs join. */
  private async syncPrs(force: boolean, signal?: AbortSignal): Promise<void> {
    if (!this.stepper) return;
    const dirs = [...(this.o.receiptDirs ?? []), this.o.stateDir];
    const key = `${this.o.ledger.listReceipts().length}`;
    if (!force && key === this.lastSyncKey) return;
    this.lastSyncKey = key;
    const loaded = loadDriftSubjects({ receiptDirs: dirs });
    const prepared = await prepareDriftSubjects({
      gitDir: this.driftGitDir,
      loaded: loaded.subjects,
      upstreamUrl: this.o.upstreamUrl!,
      fetch: this.o.fetch,
      signal,
    });
    signal?.throwIfAborted();
    const added = this.stepper.addSubjects(prepared.usable.map((s) => s.subject));
    this.cachedPending = null;
    if (added > 0) this.o.log({ event: 'drift_prs_added', added, total: this.stepper.subjectCount });
  }

  /** Called after a repair task: a PR opened during this shift joins the drift lane. */
  async syncNewPrs(): Promise<void> {
    if (!this.stepper) return;
    try {
      await this.syncPrs(false);
    } catch (err) {
      this.o.log({ event: 'drift_sync_failed', error: errText(err) });
    }
  }

  driftPending(): boolean {
    if (!this.stepper) return false;
    this.cachedPending ??= this.stepper.pendingSteps().filter((c) => !this.failedSteps.has(c));
    return this.cachedPending.length > 0;
  }

  private isBacklog(commit: string): boolean {
    const head = this.state.drift.initialUpstreamHead;
    return head === null ? true : gitHeadsAncestor(this.driftGitDir, commit, head);
  }

  driftOutcomes(): ReturnType<NightwatchLedgerStore['listDriftOutcomes']> {
    return this.driftEnabled ? this.o.ledger.listDriftOutcomes() : [];
  }

  /** Runs exactly one upstream step for every PR. Returns false when there was nothing to do. */
  async driftStep(signal?: AbortSignal): Promise<boolean> {
    if (!this.stepper || signal?.aborted || !this.driftPending()) return false;
    const registry = new ProcessTreeRegistry();
    let cleanup: Promise<void> | undefined;
    const abort = () => { cleanup = registry.abort('drift-step-abort'); };
    signal?.addEventListener('abort', abort, { once: true });
    const commit = this.cachedPending![0];
    await this.progress('drift', `Drift check at ${commit.slice(0, 12)}`, async (report) => {
      try {
        const label = this.isBacklog(commit) ? 'backlog' : 'arrived';
        const res = await this.stepper!.runStep(commit, registry);
        signal?.throwIfAborted();
        const d = this.state.drift;
        this.state = {
          ...this.state,
          drift: {
            ...d,
            backlogSteps: d.backlogSteps + (label === 'backlog' ? 1 : 0),
            arrivedSteps: d.arrivedSteps + (label === 'arrived' ? 1 : 0),
          },
        };
        this.save();
        const outcomes = res.outcomes.map((r) => `${r.prId}:${r.outcome}`);
        report(`${res.checked} PR(s) checked; ${outcomes.join(', ') || 'no new outcomes'}`);
        this.o.log({
          event: 'drift_step',
          upstreamCommit: commit,
          source: label,
          checked: res.checked,
          alreadyRecorded: res.skippedAlreadyRecorded,
          outcomes,
        });
      } catch (err) {
        if (signal?.aborted) return report('interrupted; drift step remains pending');
        // The step stays pending; a persistent failure must not spin forever.
        report(`drift check failed: ${errText(err)}`);
        this.o.log({ event: 'drift_step_failed', upstreamCommit: commit, error: errText(err) });
        this.failedSteps.add(commit);
        this.cachedPending = null;
        return;
      }
      this.cachedPending = null;
    }).finally(async () => {
      signal?.removeEventListener('abort', abort);
      await cleanup;
    });
    return !signal?.aborted;
  }

  // ---- watch ----

  fetchDue(): boolean {
    if (!this.watchEnabled || !this.driftEnabled) return false;
    return this.lastFetchMs === null || this.o.now() - this.lastFetchMs >= this.intervalMs;
  }

  /** Milliseconds until the next fetch is due (0 when due; Infinity without a drift lane). */
  msUntilFetch(): number {
    if (!this.watchEnabled || !this.driftEnabled) return Number.POSITIVE_INFINITY;
    if (this.lastFetchMs === null) return 0;
    return Math.max(0, this.intervalMs - (this.o.now() - this.lastFetchMs));
  }

  /** Fetches upstream again and queues any new steps. A failure is logged and retried at the next interval. */
  async fetchAgain(signal?: AbortSignal): Promise<void> {
    await this.progress('drift', 'Drift: refresh upstream', async (report) => {
      const head = await this.fetchUpstream('interval', signal);
      if (head === null) return report(`fetch failed: ${this.state.drift.lastError}`);
      if (!this.stepper) {
        // The first fetch failed earlier; start the lane now.
        this.stepper = new DriftStepper({
          env: { gitDir: this.driftGitDir, repoRoot: this.o.repoRoot },
          ledger: this.o.ledger,
          upstreamRef: 'refs/nightwatch/upstream',
        });
        try {
          await this.syncPrs(true, signal);
          report(`upstream ${head.slice(0, 12)}; ${this.stepper.subjectCount} PR(s) to watch`);
        } catch (err) {
          report(`initialization failed: ${errText(err)}`);
          this.o.log({ event: 'drift_init_failed', error: errText(err) });
        }
        return;
      }
      try {
        const fresh = this.stepper.refreshUpstream();
        this.cachedPending = null;
        report(`upstream ${head.slice(0, 12)}; ${fresh.length} new commit(s)`);
        if (fresh.length > 0) this.o.log({ event: 'upstream_new_commits', count: fresh.length, commits: fresh });
      } catch (err) {
        report(`refresh failed: ${errText(err)}`);
        this.o.log({ event: 'drift_refresh_failed', error: errText(err) });
      }
    });
  }

  private flakyTargets(): { suites: string[]; tzs: string[] } {
    const suites = (this.o.flakySuites ?? []).filter((s) => fs.existsSync(path.join(this.o.repoRoot, s)));
    const tzs = ['UTC', ...(this.o.flakyTzVariants ?? DEFAULT_FLAKY_TZ_VARIANTS)].filter((t, i, a) => a.indexOf(t) === i);
    return { suites, tzs };
  }

  private nextFlakyTarget() {
    const { suites, tzs } = this.flakyTargets();
    if (!suites.length) return null;
    const commit = this.o.currentCommit();
    const target = pickFlakyTarget({ state: this.state, suites, tzs, commit, limit: this.watchEnabled ? undefined : this.flakyRuns });
    return target && { ...target, commit };
  }

  flakyRoundAvailable(): boolean {
    return !this.o.shouldStop() && this.o.now() < this.o.deadlineMs && this.nextFlakyTarget() !== null;
  }

  /** A report uses one timezone's denominator; different environments are never pooled. */
  nextFlakyHandoff(): { id: string; detection: FlakyDetectionResult } | undefined {
    const { suites, tzs } = this.flakyTargets();
    if (!suites.length) return undefined;
    const commit = this.o.currentCommit();
    for (const suite of suites) {
      const id = flakyHandoffId(suite, commit);
      if (this.state.flakyHandedOff?.includes(id)) continue;
      const counts = tzs.flatMap((tz) => this.state.flaky[flakyKey(suite, commit, tz)] ?? []);
      const base = counts.find((c) => c.runs >= this.flakyRuns && classifyFlakyCounts(c.runs - c.failures, c.failures) === 'flaky');
      if (!base) continue;
      const others = counts.filter((c) => c !== base);
      const sample = base.firstFailure;
      return { id, detection: {
        suiteFile: suite, repoRoot: this.o.repoRoot, baseCommit: commit, tz: base.tz,
        tzVariantsChecked: others.map((c) => c.tz),
        runs: base.runs, passedRuns: base.runs - base.failures, failedRuns: base.failures,
        flakeRate: base.failures / base.runs, wilsonCi95: computeWilsonCi95(base.failures, base.runs),
        classification: 'flaky', statisticalRule: DEFAULT_FLAKY_STATISTICAL_RULE,
        failingTestNames: sample?.failingTests ?? [], failingAssertions: sample?.failingAssertions ?? [],
        // Only retain a representative failure, not a second, independently counted set of trials.
        trials: sample ? [sample] : [], meanDurationMs: 0, minDurationMs: 0, maxDurationMs: 0,
        tzVariantResults: others.map((c) => ({
          tz: c.tz, passed: c.failures === 0, exitCode: c.firstFailure?.exitCode ?? (c.failures > 0 ? 1 : 0),
          durationMs: c.firstFailure?.durationMs ?? 0, failingTests: c.firstFailure?.failingTests ?? [],
          failingAssertions: c.firstFailure?.failingAssertions ?? [],
        })),
        detectedAt: new Date(this.o.now()).toISOString(),
      } };
    }
    return undefined;
  }

  markFlakyHandedOff(id: string): void {
    this.state = { ...this.state, flakyHandedOff: [...(this.state.flakyHandedOff ?? []), id] };
    this.save();
  }

  /** One rotating round: `roundRuns` trials of one suite in one timezone at the current commit. */
  async flakyRound(signal?: AbortSignal): Promise<boolean> {
    const target = this.nextFlakyTarget();
    if (!target || signal?.aborted) return false;
    const { commit } = target;
    const runs = target.runs < this.flakyRuns ? Math.min(this.roundRuns, this.flakyRuns - target.runs) : this.roundRuns;
    const id = `round-${this.state.nextRound}`;
    const runner = this.o.trialRunner ?? runSingleIsolatedSuiteTrial;
    const registry = new ProcessTreeRegistry();
    let cleanup: Promise<void> | undefined;
    const abort = () => { cleanup = registry.abort('flaky-round-abort'); };
    signal?.addEventListener('abort', abort, { once: true });
    const run = async (report: (result: string) => void): Promise<boolean> => {
      report('piece interrupted; no trials counted');
      let failures = 0;
      let firstFailure: FlakyRerunTrial | undefined;
      for (let i = 0; i < runs; i++) {
        // an unfinished round is discarded, never half counted
        if (signal?.aborted || this.o.shouldStop() || this.o.now() >= this.o.deadlineMs) return false;
        const t = await runner({
          repoRoot: this.o.repoRoot,
          suiteFile: target.suite,
          tz: target.tz,
          shuffleSeed: null,
          processRegistry: registry,
        });
        if (!t.passed) {
          failures += 1;
          firstFailure ??= { ...t, runIndex: i + 1 };
        }
      }
      if (signal?.aborted) return false;
      if (this.o.currentCommit() !== commit) {
        report('checkout moved; no trials counted');
        return false;
      }
      this.state = applyFlakyRound(this.state, {
        id, suite: target.suite, commit, tz: target.tz, runs, failures, firstFailure,
      });
      this.save();
      const total = summarizeFlakyCount(this.state.flaky[flakyKey(target.suite, commit, target.tz)]);
      report(`${failures}/${runs} failed; cumulative ${total.failures}/${total.runs} (${total.classification})`);
      this.o.log({
        event: 'flaky_round',
        round: id,
        suite: target.suite,
        commit,
        tz: target.tz,
        roundRuns: runs,
        roundFailures: failures,
        cumulativeRuns: total.runs,
        cumulativeFailures: total.failures,
        wilsonCi95: total.wilsonCi95,
        classification: total.classification,
      });
      return true;
    };
    try {
      return await this.progress('flaky', `Flaky ${id}: ${runs} trial(s) of ${target.suite} (TZ=${target.tz})`, run);
    } finally {
      signal?.removeEventListener('abort', abort);
      await cleanup;
    }
  }

  /** Writes the time accounting to the run log. */
  logAccounting(): void {
    for (const close of this.activeTimers) close();
    this.o.log({ event: 'time_accounting', ...this.accountingReport() });
  }

  accountingReport(): Record<string, unknown> {
    const a = this.state.accounting;
    return {
      repairMs: a.repairMs,
      driftCheckMs: a.driftMs,
      flakyRerunMs: a.flakyMs,
      idleWaitMs: a.idleMs,
      note: 'idleWaitMs is time spent waiting; it is not work.',
      driftBacklogSteps: this.state.drift.backlogSteps,
      driftArrivedSteps: this.state.drift.arrivedSteps,
      fetches: this.state.drift.fetches,
      fetchFailures: this.state.drift.fetchFailures,
    };
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
