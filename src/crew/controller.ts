/**
 * Crew controller: the only place that runs the loop. It holds the run lease (heartbeat every 30 s), checks the
 * STOP file between steps and every 5 s inside waits, stops starting new Fixer jobs a grace period before the
 * deadline, and calls `finish` (the Reporter) while it still owns the lease. It starts no roles itself; the
 * caller passes `step`, which does one unit of work and says whether it did any.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_LEASE_MS, RunLease } from './lease.js';
import type { RunLog } from './runlog.js';

export type StopReason = 'stop_file' | 'deadline' | 'lease_lost' | 'idle_done' | 'step_error';

export interface StepContext {
  /** False inside the grace period before the deadline: in-flight work may finish, no new Fixer job may start. */
  readonly acceptNewFixerJobs: boolean;
  /** Aborted at the deadline, when STOP appears, or on lease loss. Long work must honour it. */
  readonly signal: AbortSignal;
  /** Sleeps up to `ms`, returning early (false) on stop. Checks the STOP file at least every 5 s. */
  sleep(ms: number): Promise<boolean>;
}

export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 10;
const DEFAULT_ABORT_CLEANUP_MS = 5_000;
const HARD_STOP = Symbol('hard stop');

/** Give cooperative work time to unwind, but never wait indefinitely for a broken step. */
async function boundedStep<T>(signal: AbortSignal, cleanupMs: number, work: () => Promise<T>): Promise<T | typeof HARD_STOP> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = () => {};
  const limit = new Promise<typeof HARD_STOP>((resolve) => {
    onAbort = () => { timer = setTimeout(() => resolve(HARD_STOP), cleanupMs); };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([limit, work()]);
  } finally {
    signal.removeEventListener('abort', onAbort);
    clearTimeout(timer);
  }
}

/** Thrown by `step` so the controller can say which role and job failed. */
export class StepFailure extends Error {
  constructor(
    readonly role: string,
    readonly jobId: string,
    message: string,
  ) {
    super(message);
    this.name = 'StepFailure';
  }
}

export interface StepError {
  readonly role: string;
  readonly jobId: string;
  readonly message: string;
  /** Failures in a row, this one included. */
  readonly consecutive: number;
  /** True when this failure reached the limit and the run is ending; mark the job as needing a person. */
  readonly giveUp: boolean;
}

export interface ControllerConfig {
  /** Failures in a row before the run stops. Default 10. */
  readonly maxConsecutiveFailures?: number;
  /** First back-off after a failed step; doubles per consecutive failure, at most 60 s. Default 1 s. */
  readonly errorBackoffMs?: number;
  readonly stateDir: string;
  readonly owner: string;
  /** Epoch ms after which the run ends. */
  readonly deadlineMs: number;
  /** No new Fixer jobs in the last `graceMs` before the deadline. */
  readonly graceMs: number;
  readonly leaseMs?: number;
  readonly heartbeatMs?: number;
  readonly stopPollMs?: number;
  /** Maximum time to wait for an aborted step to clean up. Default 5 s. */
  readonly abortCleanupMs?: number;
  /** Pause between steps that did no work. */
  readonly idleMs?: number;
  /** Stop when `step` reports no work and nothing is pending (used by tests and `--once`). */
  readonly stopWhenIdle?: boolean;
  readonly stopFilePath?: string;
  readonly now?: () => number;
  readonly log?: RunLog;
}

export interface ControllerHandlers {
  /** Called once, after acquisition, to enqueue initial work. */
  onStart?(): Promise<void> | void;
  /** One unit of work. True when it did something, false when idle, 'waiting' when it only waited for work to come. */
  step(ctx: StepContext): Promise<boolean | 'waiting'>;
  /** Accounts for time spent in controller waits, including failure backoff. */
  trackIdle?(wait: () => Promise<boolean>): Promise<boolean>;
  /** Called after an abort, so the caller can release claims before finishing. */
  onStop?(reason: StopReason): Promise<void> | void;
  /** Called after every failed step. */
  onStepError?(failure: StepError): Promise<void> | void;
  /** The Reporter. Runs once after the loop ends, unless the controller lost its lease. */
  finish(reason: StopReason): Promise<void> | void;
}

export interface ControllerResult {
  readonly reason: StopReason;
  readonly steps: number;
  readonly error?: string;
}

export function stopFileReason(stopFile: string): string | null {
  if (!fs.existsSync(stopFile)) return null;
  try {
    return fs.readFileSync(stopFile, 'utf8').trim().slice(0, 200) || 'STOP file present';
  } catch {
    return 'STOP file present';
  }
}

export async function runController(config: ControllerConfig, handlers: ControllerHandlers, acquired?: RunLease): Promise<ControllerResult> {
  const now = config.now ?? Date.now;
  const stopFile = path.resolve(config.stopFilePath ?? path.join(config.stateDir, 'STOP'));
  const lease = acquired ?? RunLease.acquire(path.join(config.stateDir, 'controller.lease'), config.owner, config.leaseMs ?? DEFAULT_LEASE_MS, now);
  acquired?.verify(config.stateDir);
  const abort = new AbortController();
  const log = config.log;
  let reason: StopReason | undefined;
  let steps = 0;
  let error: string | undefined;
  let failures = 0;
  const maxFailures = config.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;

  const stop = (why: StopReason) => {
    reason ??= why;
    abort.abort(new Error(`crew stopped: ${why}`));
  };
  let deadline: ReturnType<typeof setTimeout>;
  const scheduleDeadline = () => {
    deadline = setTimeout(() => {
      if (now() >= config.deadlineMs) stop('deadline');
      else scheduleDeadline();
    }, Math.max(0, Math.min(2 ** 31 - 1, config.deadlineMs - now())));
  };
  scheduleDeadline();

  const heartbeat = setInterval(() => {
    if (!lease.renew()) stop('lease_lost');
    log?.heartbeatIfDue('controller alive');
  }, config.heartbeatMs ?? 30_000);
  const stopWatch = setInterval(() => {
    if (stopFileReason(stopFile) !== null) stop('stop_file');
    else if (now() >= config.deadlineMs) stop('deadline');
  }, config.stopPollMs ?? 5_000);
  heartbeat.unref();
  stopWatch.unref();

  const wait = async (ms: number): Promise<boolean> => {
    const end = now() + ms;
    while (now() < end) {
      if (abort.signal.aborted || stopFileReason(stopFile) !== null) return false;
      await new Promise((r) => setTimeout(r, Math.max(1, Math.min(250, end - now()))));
    }
    return !abort.signal.aborted;
  };
  const sleep = (ms: number): Promise<boolean> => handlers.trackIdle ? handlers.trackIdle(() => wait(ms)) : wait(ms);

  try {
    log?.write('controller', '-', 'start', `owner ${config.owner}, deadline ${new Date(config.deadlineMs).toISOString()}`);
    await handlers.onStart?.();
    while (reason === undefined) {
      if (stopFileReason(stopFile) !== null) {
        stop('stop_file');
        break;
      }
      if (now() >= config.deadlineMs) {
        stop('deadline');
        break;
      }
      let worked: boolean | 'waiting';
      try {
        const result = await boundedStep(abort.signal, config.abortCleanupMs ?? DEFAULT_ABORT_CLEANUP_MS, () => handlers.step({
          acceptNewFixerJobs: now() < config.deadlineMs - config.graceMs,
          signal: abort.signal,
          sleep,
        }));
        if (result === HARD_STOP) {
          log?.write('controller', '-', 'step_abandoned', `step ignored abort (${reason})`);
          break;
        }
        worked = result;
      } catch (caught) {
        if (now() >= config.deadlineMs) stop('deadline');
        if (abort.signal.aborted) break;
        error = caught instanceof Error ? caught.message : String(caught);
        failures += 1;
        const role = caught instanceof StepFailure ? caught.role : 'controller';
        const jobId = caught instanceof StepFailure ? caught.jobId : '-';
        const giveUp = failures >= maxFailures;
        log?.write(role, jobId, 'step_failed', `${failures}/${maxFailures}: ${error}`);
        try {
          await handlers.onStepError?.({ role, jobId, message: error, consecutive: failures, giveUp });
        } catch (hookError) {
          log?.write('controller', jobId, 'step_error_hook_failed', String(hookError));
        }
        if (giveUp) {
          reason = 'step_error';
          break;
        }
        await sleep(Math.min(60_000, (config.errorBackoffMs ?? 1_000) * 2 ** (failures - 1)));
        continue;
      }
      steps += 1;
      // An idle step proves nothing about the failing job, so only real work resets the count.
      if (worked === true) failures = 0;
      if (reason !== undefined) break;
      if (!worked) {
        if (config.stopWhenIdle) reason = 'idle_done';
        else await sleep(config.idleMs ?? 2_000);
      }
    }
    log?.write('controller', '-', 'stopping', reason);
    if (abort.signal.aborted && reason) await handlers.onStop?.(reason);
  } finally {
    clearTimeout(deadline!);
    clearInterval(stopWatch);
    try {
      if (lease.held()) await handlers.finish(reason ?? 'step_error');
      else reason = 'lease_lost';
    } finally {
      clearInterval(heartbeat);
      if (!acquired) lease.release();
    }
  }
  return { reason: reason ?? 'step_error', steps, ...(error ? { error } : {}) };
}
