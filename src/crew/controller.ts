/**
 * Crew controller: the only place that runs the loop. It holds the run lease (heartbeat every 30 s), checks the
 * STOP file between steps and every 5 s inside waits, stops starting new Fixer jobs a grace period before the
 * deadline, and always calls `finish` (the Reporter) however the loop ended. It starts no roles itself; the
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
  /** Aborted when the STOP file appears or the lease is lost. Long waits and child processes should honour it. */
  readonly signal: AbortSignal;
  /** Sleeps up to `ms`, returning early (false) on stop. Checks the STOP file at least every 5 s. */
  sleep(ms: number): Promise<boolean>;
}

export interface ControllerConfig {
  readonly stateDir: string;
  readonly owner: string;
  /** Epoch ms after which the run ends. */
  readonly deadlineMs: number;
  /** No new Fixer jobs in the last `graceMs` before the deadline. */
  readonly graceMs: number;
  readonly leaseMs?: number;
  readonly heartbeatMs?: number;
  readonly stopPollMs?: number;
  /** Pause between steps that did no work. */
  readonly idleMs?: number;
  /** Stop when `step` reports no work and nothing is pending (used by tests and `--once`). */
  readonly stopWhenIdle?: boolean;
  readonly stopFilePath?: string;
  readonly now?: () => number;
  readonly log?: RunLog;
}

export interface ControllerHandlers {
  /** One unit of work. Returns true when it did something, false when idle. */
  step(ctx: StepContext): Promise<boolean>;
  /** Called once when STOP is seen, so the caller can kill the current process tree and release claims. */
  onStop?(reason: StopReason): Promise<void> | void;
  /** The Reporter. Always runs, once, after the loop ends. */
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

export async function runController(config: ControllerConfig, handlers: ControllerHandlers): Promise<ControllerResult> {
  const now = config.now ?? Date.now;
  const stopFile = path.resolve(config.stopFilePath ?? path.join(config.stateDir, 'STOP'));
  const lease = RunLease.acquire(path.join(config.stateDir, 'controller.lease'), config.owner, config.leaseMs ?? DEFAULT_LEASE_MS, now);
  const abort = new AbortController();
  const log = config.log;
  let reason: StopReason | undefined;
  let steps = 0;
  let error: string | undefined;

  const heartbeat = setInterval(() => {
    if (!lease.renew()) {
      reason ??= 'lease_lost';
      abort.abort();
    }
    log?.heartbeatIfDue('controller alive');
  }, config.heartbeatMs ?? 30_000);
  const stopWatch = setInterval(() => {
    if (stopFileReason(stopFile) !== null) {
      reason ??= 'stop_file';
      abort.abort();
    }
  }, config.stopPollMs ?? 5_000);
  heartbeat.unref();
  stopWatch.unref();

  const sleep = async (ms: number): Promise<boolean> => {
    const end = now() + ms;
    while (now() < end) {
      if (abort.signal.aborted || stopFileReason(stopFile) !== null) return false;
      await new Promise((r) => setTimeout(r, Math.max(1, Math.min(250, end - now()))));
    }
    return !abort.signal.aborted;
  };

  try {
    log?.write('controller', '-', 'start', `owner ${config.owner}, deadline ${new Date(config.deadlineMs).toISOString()}`);
    while (reason === undefined) {
      const stop = stopFileReason(stopFile);
      if (stop !== null) {
        reason = 'stop_file';
        break;
      }
      if (now() >= config.deadlineMs) {
        reason = 'deadline';
        break;
      }
      let worked: boolean;
      try {
        worked = await handlers.step({
          acceptNewFixerJobs: now() < config.deadlineMs - config.graceMs,
          signal: abort.signal,
          sleep,
        });
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
        reason = 'step_error';
        break;
      }
      steps += 1;
      if (reason !== undefined) break;
      if (!worked) {
        if (config.stopWhenIdle) reason = 'idle_done';
        else await sleep(config.idleMs ?? 2_000);
      }
    }
    log?.write('controller', '-', 'stopping', reason);
    if (reason === 'stop_file' || reason === 'lease_lost') await handlers.onStop?.(reason);
  } finally {
    clearInterval(heartbeat);
    clearInterval(stopWatch);
    try {
      await handlers.finish(reason ?? 'step_error');
    } finally {
      lease.release();
    }
  }
  return { reason: reason ?? 'step_error', steps, ...(error ? { error } : {}) };
}
