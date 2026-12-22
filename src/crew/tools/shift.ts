/** `shift --crew`: turns the shift flags into a crew run over the real tools. */
import fs from 'node:fs';
import path from 'node:path';
import { parseDurationMs } from '../../spend-pacing.js';
import { runCrew, type CrewRunResult } from '../crew.js';
import { RunLease } from '../lease.js';
import { DEFAULT_WATCH_INTERVAL_MIN, ShiftExtras } from '../../watch-shift.js';
import { buildCrewTools, type CrewToolsDeps } from './index.js';
import { git, ToolState, type CrewToolsConfig, type RepairDriver } from './shared.js';

export interface CrewShiftOptions
  extends Omit<CrewToolsConfig, 'repairDriver' | 'tirionProviderProfile' | 'tirionModel' | 'maxModelRequests' | 'attemptTimeoutSec' | 'lanes'> {
  readonly duration: string;
  readonly budgetUsd: number;
  readonly perSessionCapUsd?: number;
  readonly maxTasks?: number;
  readonly shiftId?: string;
  readonly allowPromoteReady?: boolean;
  readonly watch?: boolean;
  readonly watchIntervalMin?: number;
  readonly watchRoundRuns?: number;
  readonly heartbeatIntervalMs?: number;
  readonly driftReceiptDirs?: readonly string[];
  readonly driftUpstreamUrl?: string;
  readonly driftUpstreamRef?: string;
  readonly stopFilePath?: string;
  readonly repairDriver?: RepairDriver;
  readonly allowFixtureSmokeMode?: boolean;
  readonly tirionProviderProfile?: string;
  readonly tirionModel?: string;
  readonly maxModelRequests?: number;
  readonly attemptTimeoutSec?: number;
  readonly lanes?: CrewToolsConfig['lanes'];
  readonly sonarPollAttempts?: number;
  readonly sonarPollIntervalMs?: number;
}

/**
 * A run that was killed keeps its id, budget and pacing clock and is resumed. A new shift in the same state
 * directory gets its own id and starts the night's budget from zero; the old spend rows are kept aside.
 */
function openRun(stateDir: string, shiftId: string | undefined): { runId: string; finish: () => void } {
  const marker = path.join(stateDir, 'crew-run-id');
  let runId = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim() : '';
  if (!runId || (shiftId && shiftId !== runId)) {
    runId = shiftId ?? `crew-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
    const budget = path.join(stateDir, 'budget.jsonl');
    if (fs.existsSync(budget)) fs.renameSync(budget, path.join(stateDir, `budget-before-${runId}.jsonl`));
    fs.rmSync(path.join(stateDir, 'shift-start'), { force: true });
    fs.writeFileSync(marker, runId);
  }
  return { runId, finish: () => fs.rmSync(marker, { force: true }) };
}

export async function runCrewShift(options: CrewShiftOptions, deps: CrewToolsDeps = {}): Promise<CrewRunResult> {
  const repairDriver = options.repairDriver ?? 'tirion';
  if (repairDriver === 'deterministic_test_patch' && process.env['VITEST'] !== 'true' && !options.allowFixtureSmokeMode) {
    throw new Error('Fixture repairs are available only in the test suite or explicit --allow-fixture-smoke mode');
  }
  if (!Number.isFinite(options.budgetUsd) || options.budgetUsd <= 0) throw new Error(`Invalid shift budgetUsd: ${options.budgetUsd}`);
  const perJobCapUsd = options.perSessionCapUsd ?? Math.min(0.35, options.budgetUsd);
  if (!(perJobCapUsd > 0) || perJobCapUsd > options.budgetUsd) throw new Error(`Invalid perSessionCapUsd: ${perJobCapUsd}`);
  const durationMs = parseDurationMs(options.duration);
  const stateDir = path.resolve(options.stateDir);
  const lease = RunLease.acquire(path.join(stateDir, 'controller.lease'), `${options.shiftId ?? 'shift'}:${process.pid}`);
  try {
    return await runLeasedShift(options, deps, stateDir, durationMs, perJobCapUsd, repairDriver, lease);
  } finally {
    lease.release();
  }
}

async function runLeasedShift(
  options: CrewShiftOptions, deps: CrewToolsDeps, stateDir: string, durationMs: number, perJobCapUsd: number,
  repairDriver: RepairDriver, lease: RunLease,
): Promise<CrewRunResult> {
  lease.verify(stateDir);
  const tools = buildCrewTools(
    {
      ...options,
      stateDir,
      repairDriver,
      tirionProviderProfile: options.tirionProviderProfile ?? 'claude_code',
      tirionModel: options.tirionModel ?? 'claude-haiku-4-5-20251001',
      maxModelRequests: options.maxModelRequests ?? 12,
      attemptTimeoutSec: options.attemptTimeoutSec ?? 120,
      lanes: options.lanes?.length ? options.lanes : ['sonar_public_test', 'lane_a_additive_test', 'lane_b_flaky_test'],
    },
    deps,
  );
  const run = openRun(stateDir, options.shiftId);
  const watchState = new ToolState(stateDir);
  const deadlineMs = Date.now() + durationMs;
  const drift = Boolean(options.driftReceiptDirs?.length && options.driftUpstreamUrl && options.driftUpstreamRef);
  try {
    const result = await runCrew(
      {
        stateDir,
        runId: run.runId,
        deadlineMs,
        graceMs: Math.min(10 * 60_000, Math.floor(durationMs / 10)),
        stopWhenIdle: !options.watch,
        ...(options.watch || drift
          ? {
              watch: {
                untilDeadline: options.watch === true,
                intervalMs: (options.watchIntervalMin ?? DEFAULT_WATCH_INTERVAL_MIN) * 60_000,
                extras: ({ log, heartbeat }) =>
                  new ShiftExtras({
                    stateDir,
                    repoRoot: options.repoRoot,
                    shiftId: run.runId,
                    ledger: watchState.ledger,
                    now: Date.now,
                    deadlineMs,
                    log,
                    heartbeat,
                    heartbeatIntervalMs: options.heartbeatIntervalMs,
                    receiptDirs: options.driftReceiptDirs,
                    upstreamUrl: options.driftUpstreamUrl,
                    upstreamRef: options.driftUpstreamRef,
                    watch: options.watch,
                    watchIntervalMin: options.watchIntervalMin,
                    watchRoundRuns: options.watchRoundRuns,
                    flakySuites: options.flakySuites,
                    currentCommit: () => git(['rev-parse', 'HEAD'], options.repoRoot).trim(),
                    shouldStop: () => Boolean(options.stopFilePath && fs.existsSync(options.stopFilePath)),
                  }),
              },
            }
          : {}),
        stopFilePath: options.stopFilePath,
        nightCapUsd: options.budgetUsd,
        perJobCapUsd,
        maxJobs: options.maxTasks ?? 5,
        allowPromoteReady: options.allowPromoteReady,
        ...(options.sonarPollAttempts || options.sonarPollIntervalMs
          ? {
              sonarWait: {
                maxPolls: options.sonarPollAttempts ?? 3,
                limitMs: 15 * 60_000,
                intervalMs: options.sonarPollIntervalMs ?? 5 * 60_000,
              },
            }
          : {}),
      },
      tools,
      lease,
    );
    if (lease.held() && (result.reason === 'idle_done' || result.reason === 'deadline')) run.finish();
    return result;
  } finally {
    tools.close();
    watchState.close();
  }
}
