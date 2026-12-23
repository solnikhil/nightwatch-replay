/** `shift --crew`: turns the shift flags into a crew run over the real tools. */
import fs from 'node:fs';
import path from 'node:path';
import { resolveSonarSettings, type SonarSettings } from '../../sonar-settings.js';
import { probeSonarPrGate } from '../../sonar-gate.js';
import { assertAllowedPublishTarget } from '../../github-publisher.js';
import { parseDurationMs } from '../../spend-pacing.js';
import { DEFAULT_UMAMI_FLAKY_CANDIDATE_SUITES } from '../../lane-b-flaky-test.js';
import { exportRunsDir } from '../../runs-export.js';
import { runCrew, type CrewRunResult } from '../crew.js';
import { RunLease } from '../lease.js';
import { DEFAULT_WATCH_INTERVAL_MIN, ShiftExtras } from '../../watch-shift.js';
import { buildCrewTools, type CrewToolsDeps } from './index.js';
import { openRun } from './run-state.js';
import { git, publishesToGitHub, ToolState, type CrewToolsConfig, type RepairDriver } from './shared.js';

export interface CrewShiftOptions
  extends Omit<CrewToolsConfig, 'deadlineMs' | 'repairDriver' | 'tirionProviderProfile' | 'tirionModel' | 'maxModelRequests' | 'attemptTimeoutSec' | 'lanes'> {
  readonly duration: string;
  readonly budgetUsd: number;
  readonly runsDir?: string;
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
  readonly sonarProbePr?: string;
  readonly sonarPollAttempts?: number;
  readonly sonarPollIntervalMs?: number;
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
  const sonar = resolveSonarSettings(options);
  if (publishesToGitHub(options)) {
    assertAllowedPublishTarget(options.githubPublishRepo!);
    try {
      await probeSonarPrGate(sonar, { pullRequestKey: options.sonarProbePr, fetchImpl: options.fetchImpl });
    } catch (error) {
      throw new Error(`GitHub publishing requires working SonarQube PR gate access: ${(error as Error).message}`);
    }
  }
  const stateDir = path.resolve(options.stateDir);
  const lease = RunLease.acquire(path.join(stateDir, 'controller.lease'), `${options.shiftId ?? 'shift'}:${process.pid}`);
  try {
    return await runLeasedShift(options, deps, stateDir, durationMs, perJobCapUsd, repairDriver, lease, sonar);
  } finally {
    lease.release();
  }
}

async function runLeasedShift(
  options: CrewShiftOptions, deps: CrewToolsDeps, stateDir: string, durationMs: number, perJobCapUsd: number,
  repairDriver: RepairDriver, lease: RunLease, sonar: SonarSettings,
): Promise<CrewRunResult> {
  lease.verify(stateDir);
  const lanes = options.lanes?.length ? options.lanes : (['sonar_public_test', 'lane_a_additive_test', 'lane_b_flaky_test'] as const);
  const flakySuites = lanes.includes('lane_b_flaky_test')
    ? [...new Set((options.flakySuites ?? DEFAULT_UMAMI_FLAKY_CANDIDATE_SUITES).map((suite) => suite.replaceAll('\\', '/')))] : [];
  const run = openRun(stateDir, options.shiftId, durationMs, options.budgetUsd);
  const { deadlineMs, startedAtMs } = run;
  const tools = buildCrewTools(
    {
      ...options,
      stateDir,
      deadlineMs,
      repairDriver,
      tirionProviderProfile: options.tirionProviderProfile ?? 'claude_code',
      tirionModel: options.tirionModel ?? 'claude-haiku-4-5-20251001',
      maxModelRequests: options.maxModelRequests ?? 12,
      attemptTimeoutSec: options.attemptTimeoutSec ?? 120,
      lanes,
    },
    deps,
    sonar,
  );
  let watchState: ToolState | undefined;
  try {
    lease.verify(stateDir);
    const drift = Boolean(options.driftReceiptDirs?.length && options.driftUpstreamUrl && options.driftUpstreamRef);
    const extrasState = options.watch || drift || flakySuites.length ? new ToolState(stateDir) : undefined;
    watchState = extrasState;
    const result = await runCrew(
      {
        stateDir,
        runId: run.runId,
        deadlineMs,
        graceMs: Math.min(10 * 60_000, Math.floor((deadlineMs - startedAtMs) / 10)),
        stopWhenIdle: !options.watch,
        ...(extrasState
          ? {
              watch: {
                untilDeadline: options.watch === true,
                intervalMs: (options.watchIntervalMin ?? DEFAULT_WATCH_INTERVAL_MIN) * 60_000,
                extras: ({ log, heartbeat }) =>
                  new ShiftExtras({
                    stateDir,
                    repoRoot: options.repoRoot,
                    shiftId: run.runId,
                    ledger: extrasState.ledger,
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
                    flakySuites,
                    flakyRuns: options.flakyRuns,
                    trialRunner: deps.flakyTrialRunner,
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
    if (!lease.held() || result.reason === 'lease_lost') return result;
    const exportedPaths = options.runsDir ? exportRunsDir({
      runsDir: options.runsDir,
      shiftLogPath: result.logPath,
      summaryMarkdown: fs.readFileSync(result.reportPath, 'utf8'),
      morningReportHtmlPath: result.morningHtmlPath,
      morningReportJsonPath: result.morningJsonPath,
    }) : undefined;
    if (result.reason === 'idle_done' || result.reason === 'deadline') run.finish();
    return exportedPaths ? { ...result, exportedPaths } : result;
  } finally {
    tools.close();
    watchState?.close();
  }
}
