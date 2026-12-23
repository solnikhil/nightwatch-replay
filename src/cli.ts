#!/usr/bin/env node
import { parseReviewNotes } from './morning-attention.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCrewShift, type CrewShiftOptions } from './crew/tools/shift.js';
import { rebuildCrewExport } from './crew/roles/reporter.js';
import { runDriftCommand } from './drift-command.js';
import { runBehavioralE2eReplay } from './e2e-replay.js';
import { inferLegacyEvidenceKind } from './evidence-freezer.js';
import {
  DEFAULT_FLAKY_DETECTION_RUNS,
  DEFAULT_UMAMI_FLAKY_CANDIDATE_SUITES,
  buildRerunStatisticsEvidence,
  detectFlakySuite,
  diagnoseFlakySuite,
  renderFlakyDiagnosisMarkdown,
} from './lane-b-flaky-test.js';
import { NightwatchLedgerStore } from './ledger-store.js';
import { exportMorningReportArtifacts } from './morning-report-html.js';
import { OmegaCheckpointEngine } from './omega-checkpoints.js';
import { formatPreflightReportText, runPreflightChecks } from './preflight.js';
import {
  captureRecoverySnapshot,
  DEFAULT_RECOVERY_TIMEOUT_SEC,
  renderRecoveryProofMarkdown,
  waitForRecovery,
  runAutomatedRecoveryProof,
  verifyPostRecoveryInvariants,
  type RecoverySnapshot,
} from './recovery-proof.js';
import { replayStoredRun, startReportServer } from './report-server.js';
import { resolveSonarSettings } from './sonar-settings.js';
import { fetchSonarOpenIssues, rankAllSonarIssues } from './sonar-scout.js';
import type { PublishTargetMode, WorkLane } from './types.js';
import { ProcessTreeRegistry, recordSpawnedPids } from './win-process-tree.js';

function parseArgs(argv: string[]): {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const [command = 'help', ...rest] = argv;
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { command, positionals, flags };
}

function strFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const val = flags[name];
  return typeof val === 'string' ? val : undefined;
}

function numFlag(flags: Record<string, string | boolean>, name: string): number | undefined {
  const val = strFlag(flags, name);
  if (val === undefined) return undefined;
  const parsed = Number(val);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parsePublishModeFlag(
  flags: Record<string, string | boolean>,
  githubRepo?: string,
): PublishTargetMode | undefined {
  const raw = strFlag(flags, 'publish');
  if (raw === undefined) return undefined;
  if (raw !== 'local' && raw !== 'github') {
    throw new Error(`Invalid --publish value "${raw}" (expected "local" or "github").`);
  }
  if (raw === 'github' && !githubRepo) {
    throw new Error('--publish github requires --github-repo <owner/repo>.');
  }
  return raw;
}

function parseWorkLanesFlag(raw: string | undefined): WorkLane[] | undefined {
  if (!raw) return undefined;
  const tokens = raw
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.includes('all')) {
    return ['sonar_public_test', 'lane_a_additive_test', 'lane_b_flaky_test'];
  }
  const lanes: WorkLane[] = [];
  for (const tok of tokens) {
    if (tok === 'sonar' || tok === 'sonar_public_test') lanes.push('sonar_public_test');
    else if (tok === 'lane-a' || tok === 'lane_a' || tok === 'lane_a_additive_test') lanes.push('lane_a_additive_test');
    else if (tok === 'lane-b' || tok === 'lane_b' || tok === 'lane_b_flaky_test') lanes.push('lane_b_flaky_test');
    else throw new Error(`Unknown lane "${tok}" (expected sonar|lane-a|lane-b|all).`);
  }
  return Array.from(new Set(lanes));
}

function buildShiftArgsForRecoveryProof(flags: Record<string, string | boolean>): string[] {
  const passThroughStringFlags = [
    'repo',
    'state-dir',
    'duration',
    'budget-usd',
    'per-session-cap-usd',
    'attempt-timeout-sec',
    'max-model-requests',
    'heartbeat-interval-ms',
    'stop-file',
    'shift-id',
    'max-tasks',
    'publish',
    'driver',
    'lanes',
    'flaky-suites',
    'flaky-runs',
    'flaky-candidate-runs',
    'sonar-host',
    'sonar-pr',
    'sonar-project',
    'sonar-branch',
    'scout-ranking',
    'github-repo',
    'github-base',
    'sonar-poll-attempts',
    'sonar-poll-interval-ms',
    'tirion-model',
    'tirion-provider-profile',
    'preferred-rule',
    'preferred-file',
    'receipts',
    'upstream-url',
    'upstream-ref',
    'watch-interval-min',
    'watch-round-runs',
    'runs-dir',
  ];
  const args: string[] = [];
  for (const key of passThroughStringFlags) {
    const val = strFlag(flags, key);
    if (val !== undefined) {
      args.push(`--${key}`, val);
    }
  }
  if (flags['allow-fixture-smoke']) {
    args.push('--allow-fixture-smoke');
  }
  for (const name of ['watch', 'crew', 'allow-promote-ready']) {
    if (flags[name]) args.push(`--${name}`);
  }
  return args;
}

/** Drift lane, watch and runs-dir settings shared by `shift` and `preflight`. */
function driftWatchFlags(flags: Record<string, string | boolean>): {
  driftReceiptDirs?: string[];
  driftUpstreamUrl?: string;
  driftUpstreamRef?: string;
  watch: boolean;
  watchIntervalMin?: number;
  runsDir?: string;
} {
  const receipts = strFlag(flags, 'receipts');
  return {
    driftReceiptDirs: receipts
      ? receipts
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : undefined,
    driftUpstreamUrl: strFlag(flags, 'upstream-url'),
    driftUpstreamRef: strFlag(flags, 'upstream-ref'),
    watch: Boolean(flags['watch']),
    watchIntervalMin: numFlag(flags, 'watch-interval-min'),
    runsDir: strFlag(flags, 'runs-dir'),
  };
}

/** Settings the crew does not have. Refused, because ignoring one could start paid work the caller did not mean. */
const UNSUPPORTED_SHIFT_FLAGS = [
  'legacy',
  'max-attempts-per-turn',
  'max-task-failures',
  'task-timeout-sec',
  'backoff-base-ms',
  'backoff-max-ms',
  'sonar-initial-delay-ms',
  'lane-schedule',
  'source',
  // The crew Publisher writes (push, PR body, ready), so a read-only request cannot be honoured.
  'github-reconcile-only',
];
const UNSUPPORTED_RUN_FLAGS = [...UNSUPPORTED_SHIFT_FLAGS, 'stop-after', 'delay-stage', 'delay-ms', 'max-attempts'];

function refuseFlags(flags: Record<string, string | boolean>, names: readonly string[]): void {
  const refused = names.filter((name) => flags[name] !== undefined).map((name) => `--${name}`);
  if (refused.length > 0) throw new Error(`${refused.join(', ')}: not supported by the crew`);
}

/** The crew settings shared by `shift` and the single-task `run`/`resume`. */
function crewOptions(
  flags: Record<string, string | boolean>,
  defaults: { stateDirName: string; budgetUsd: number },
): CrewShiftOptions {
  const githubRepo = strFlag(flags, 'github-repo');
  const publishMode = parsePublishModeFlag(flags, githubRepo);
  const flakySuitesRaw = strFlag(flags, 'flaky-suites');
  return {
    repoRoot: strFlag(flags, 'repo') ?? path.resolve(process.cwd(), '..', 'umami-reference'),
    stateDir: strFlag(flags, 'state-dir') ?? path.resolve(process.cwd(), defaults.stateDirName),
    duration: strFlag(flags, 'duration') ?? '1h',
    budgetUsd: numFlag(flags, 'budget-usd') ?? defaults.budgetUsd,
    runsDir: strFlag(flags, 'runs-dir'),
    shiftId: strFlag(flags, 'shift-id'),
    perSessionCapUsd: numFlag(flags, 'per-session-cap-usd'),
    maxTasks: numFlag(flags, 'max-tasks'),
    allowPromoteReady: Boolean(flags['allow-promote-ready']),
    ...driftWatchFlags(flags),
    watchRoundRuns: numFlag(flags, 'watch-round-runs'),
    heartbeatIntervalMs: numFlag(flags, 'heartbeat-interval-ms'),
    maxModelRequests: numFlag(flags, 'max-model-requests'),
    attemptTimeoutSec: numFlag(flags, 'attempt-timeout-sec'),
    stopFilePath: strFlag(flags, 'stop-file'),
    publishMode,
    githubPublishRepo: publishMode === 'local' ? undefined : githubRepo,
    githubBaseBranch: strFlag(flags, 'github-base'),
    ...sonarFlags(flags),
    sonarProbePr: strFlag(flags, 'sonar-pr'),
    scoutRankingPath: strFlag(flags, 'scout-ranking'),
    sonarPollAttempts: numFlag(flags, 'sonar-poll-attempts'),
    sonarPollIntervalMs: numFlag(flags, 'sonar-poll-interval-ms'),
    tirionModel: strFlag(flags, 'tirion-model'),
    tirionProviderProfile: strFlag(flags, 'tirion-provider-profile'),
    repairDriver: strFlag(flags, 'driver') === 'deterministic_test_patch' ? 'deterministic_test_patch' : 'tirion',
    allowFixtureSmokeMode: Boolean(flags['allow-fixture-smoke']),
    lanes: parseWorkLanesFlag(strFlag(flags, 'lanes')),
    flakySuites: flakySuitesRaw ? flakySuitesRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
    flakyRuns: numFlag(flags, 'flaky-runs'),
    flakyCandidateRuns: numFlag(flags, 'flaky-candidate-runs'),
    preferredSonarRule: strFlag(flags, 'preferred-rule'),
    preferredTargetFile: strFlag(flags, 'preferred-file'),
  };
}

async function runShift(options: CrewShiftOptions): Promise<void> {
  recordSpawnedPids(path.resolve(options.stateDir));
  console.log(JSON.stringify(await runCrewShift(options), null, 2));
}

async function handleRecoveryProofCommand(
  positionals: readonly string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const sub = positionals[0] ?? 'run';
  const stateDir = strFlag(flags, 'state-dir') ?? path.resolve(process.cwd(), '.nightwatch-shift');
  const githubRepo = strFlag(flags, 'publish') === 'local' ? undefined : strFlag(flags, 'github-repo');

  if (sub === 'snapshot') {
    const snap = await captureRecoverySnapshot({
      stateDir,
      phase: 'pre_kill',
      controllerPid: numFlag(flags, 'controller-pid') ?? null,
      githubPublishRepo: githubRepo,
    });
    const outPath = strFlag(flags, 'out');
    if (outPath) {
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(path.resolve(outPath), `${JSON.stringify(snap, null, 2)}\n`, 'utf8');
    }
    console.log(JSON.stringify(snap, null, 2));
    return;
  }

  if (sub === 'verify') {
    const prePath = strFlag(flags, 'pre-snapshot');
    if (!prePath) {
      throw new Error('recovery-proof verify requires --pre-snapshot <path>');
    }
    const preKill = JSON.parse(fs.readFileSync(path.resolve(prePath), 'utf8')) as RecoverySnapshot;
    const postKillPath = strFlag(flags, 'post-kill-snapshot');
    const postKill = postKillPath
      ? (JSON.parse(fs.readFileSync(path.resolve(postKillPath), 'utf8')) as RecoverySnapshot)
      : null;
    const recoveryWaitSec = numFlag(flags, 'recovery-timeout-sec') ?? DEFAULT_RECOVERY_TIMEOUT_SEC;
    const { snapshot: postRecovery, timedOut } = await waitForRecovery({
      stateDir, preKill, githubPublishRepo: githubRepo, timeoutSec: recoveryWaitSec,
    });
    const mode = strFlag(flags, 'mode') === 'automated_taskkill' ? 'automated_taskkill' : 'manual_reboot';
    const verdict = verifyPostRecoveryInvariants({
      mode, preKill, postKill, postRecovery,
      allowActiveNextWorker: postRecovery.shiftRun?.status === 'running' && postRecovery.activeWorkerLeases.length > 0,
    });
    const proof = { ...verdict, passed: !timedOut && verdict.passed, recoveryWaitSec, recoveryTimedOut: timedOut };
    const outPath = strFlag(flags, 'out');
    if (outPath) {
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(path.resolve(outPath), `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
    }
    const mdOutPath = strFlag(flags, 'md-out');
    if (mdOutPath) {
      fs.mkdirSync(path.dirname(path.resolve(mdOutPath)), { recursive: true });
      fs.writeFileSync(path.resolve(mdOutPath), renderRecoveryProofMarkdown(proof), 'utf8');
    }
    console.log(JSON.stringify(proof, null, 2));
    if (!proof.passed) {
      process.exitCode = 1;
    }
    return;
  }

  if (sub === 'run') {
    const cliEntryPath = fileURLToPath(import.meta.url);
    const shiftCliArgs = buildShiftArgsForRecoveryProof(flags);
    const proof = await runAutomatedRecoveryProof({
      cliEntryPath,
      stateDir,
      shiftCliArgs,
      githubPublishRepo: githubRepo,
      minKillDelaySec: numFlag(flags, 'min-kill-delay-sec'),
      maxKillDelaySec: numFlag(flags, 'max-kill-delay-sec'),
      minKillDelayMin: numFlag(flags, 'min-kill-delay-min'),
      maxKillDelayMin: numFlag(flags, 'max-kill-delay-min'),
      kills: numFlag(flags, 'kills'),
      waitForActiveWorkerTimeoutSec: numFlag(flags, 'wait-active-timeout-sec'),
      restartDelayMs: numFlag(flags, 'restart-delay-ms'),
      recoveryTimeoutSec: numFlag(flags, 'recovery-timeout-sec'),
    });
    console.log(JSON.stringify(proof, null, 2));
    if (!proof.passed) {
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`Unknown recovery-proof subcommand: ${sub} (expected run|snapshot|verify)`);
}

function sonarFlags(flags: Record<string, string | boolean>) {
  return { sonarHostUrl: strFlag(flags, 'sonar-host'), sonarProjectKey: strFlag(flags, 'sonar-project'), sonarBranch: strFlag(flags, 'sonar-branch') };
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { command, positionals, flags } = parseArgs(argv);

  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(`Nightwatch Replay CLI

Commands:
  run            --repo <path> --state-dir <path> [--run-id <id>] one crew task; [--driver tirion|deterministic_test_patch]
                 [--max-budget-usd 1.0] [--reserve-usd 0.35] [--max-model-requests 12] [--timeout-sec 120]
                 [--tirion-model claude-haiku-4-5-20251001] [--publish local|github]
                 [--sonar-host <url>] [--sonar-project <key>] [--sonar-branch <branch>]
                 [--github-repo <owner/repo>] [--github-base <branch>]
                 [--sonar-poll-attempts <n>] [--sonar-poll-interval-ms <ms>]
                 [--preferred-rule <ruleId>] [--preferred-file <path>] [--allow-promote-ready]
  resume         --repo <path> --state-dir <path> --run-id <id> [same options as run]
  replay         --state-dir <path> --run-id <id>
  inspect        --state-dir <path> [--run-id <id>]
  scout          --repo <path> [--sonar-host <url>] [--sonar-project <key>] [--sonar-branch <branch>]
  preflight      --repo <path> --state-dir <path> [--duration 6h] [--budget-usd 8] [--per-session-cap-usd 0.35]
                 [--publish local|github] [--github-repo <owner/repo>] [--sonar-host <url>]
                 [--sonar-project <key>] [--sonar-branch <branch>] [--sonar-pr <existing PR>] [--tirion-provider-profile claude_code]
                 [--allow-existing-state] [--json]
  drift          --repo <checkout> --state-dir <dir> --receipts <dir>[,<dir>...] --upstream-url <url>
                 --upstream-ref <branch> [--max-steps N] [--pr-prefix-repo owner/name]
                 [--sonar-host <url>] [--sonar-project <key>] (PR gate observations only)
  e2e            [--repo <path>] [--out-dir <path>] [--skip-live-sonar]
  recovery-proof <run|snapshot|verify> --state-dir <path>
                 [--min-kill-delay-min 30 --max-kill-delay-min 300] [--min-kill-delay-sec 5 --max-kill-delay-sec 20]
                 [--recovery-timeout-sec 1200] (run/verify exit 1 on FAIL)
                 [--kills 1|2] [shift or verification options]
  shift          --repo <path> --state-dir <path> --duration <1h|30m|...> --budget-usd <usd>
                 [--per-session-cap-usd 0.35] [--publish local|github] [--lanes sonar,lane-a,lane-b|all]
                 [--flaky-suites <s1,s2>] [--flaky-runs 20] [--flaky-candidate-runs 20]
                 [--attempt-timeout-sec 120] [--max-model-requests 12] [--heartbeat-interval-ms 15000]
                 [--stop-file <path>] [--shift-id <id>] [--max-tasks <n>]
                 [--receipts <dir>[,<dir>...] --upstream-url <url> --upstream-ref <branch>]  drift lane in the shift
                 [--watch [--watch-interval-min 15] [--watch-round-runs 5]] [--runs-dir <dir>]
                 [--sonar-host <url>] [--sonar-project <key>] [--sonar-pr <existing PR>]
                 [--sonar-branch <branch>] [--scout-ranking <path>] [--github-repo <owner/repo>]
                 [--github-base <branch>] [--sonar-poll-attempts <n>] [--sonar-poll-interval-ms <ms>]
                 [--tirion-model claude-haiku-4-5-20251001]
  flaky-scan     --repo <path> [--suites <s1,s2>] [--runs 20] [--tz-variants <tz1,tz2>] [--out <jsonPath>]
  morning        --state-dir <path> [--extra-state-dir <p1,p2>] [--scout-ranking <path>]
                 [--out <htmlPath>] [--json-out <jsonPath>] [--shift-cap-usd <usd>]
  export-crew    --state-dir <path> --runs-dir <path> [--shift-cap-usd <usd>] [--review-notes <json>]
                 rebuilds a separate redacted export + recovery proof read-only from crew state
  serve          --state-dir <path> [--extra-state-dir <p1,p2>] [--scout-ranking <path>]
                 [--shift-cap-usd <usd>] [--port 4319]
`);
    return;
  }

  if (command === 'preflight') {
    const repoRoot = strFlag(flags, 'repo') ?? path.resolve(process.cwd(), '..', 'umami-reference');
    const stateDir = strFlag(flags, 'state-dir') ?? path.resolve(process.cwd(), '.nightwatch-overnight');
    const githubRepo = strFlag(flags, 'github-repo');
    const publishMode = parsePublishModeFlag(flags, githubRepo);
    const report = await runPreflightChecks({
      repoRoot,
      stateDir,
      duration: strFlag(flags, 'duration') ?? '6h',
      budgetUsd: numFlag(flags, 'budget-usd') ?? 8.0,
      perSessionCapUsd: numFlag(flags, 'per-session-cap-usd') ?? 0.35,
      tirionProviderProfile: strFlag(flags, 'tirion-provider-profile') ?? 'claude_code',
      ...sonarFlags(flags),
      sonarProbePr: strFlag(flags, 'sonar-pr'),
      publishMode,
      githubPublishRepo: githubRepo,
      allowExistingStateDir: Boolean(flags['allow-existing-state']),
      stopFilePath: strFlag(flags, 'stop-file'),
      ...driftWatchFlags(flags),
    });
    if (flags['json']) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatPreflightReportText(report));
    }
    if (!report.ready) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'e2e') {
    const repoRoot = strFlag(flags, 'repo') ?? path.resolve(process.cwd(), '..', 'umami-reference');
    const summary = await runBehavioralE2eReplay({
      repoRoot,
      projectRoot: process.cwd(),
      workStateDir: strFlag(flags, 'out-dir'),
      skipLiveSonar: Boolean(flags['skip-live-sonar']),
    });
    console.log(JSON.stringify(summary, null, 2));
    if (!summary.passed) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'recovery-proof') {
    await handleRecoveryProofCommand(positionals, flags);
    return;
  }

  if (command === 'scout') {
    const repoRoot = path.resolve(strFlag(flags, 'repo') ?? path.resolve(process.cwd(), '..', 'umami-reference'));
    const { sonarHostUrl: hostUrl, sonarProjectKey: projectKey, sonarBranch: branch, sonarToken: token } = resolveSonarSettings(sonarFlags(flags));
    const fetched = await fetchSonarOpenIssues({
      hostUrl,
      projectKey,
      branch,
      token,
    });
    const report = rankAllSonarIssues({
      repoRoot,
      hostUrl,
      projectKey,
      branch: fetched.branch,
      analyzedBranchSha: fetched.analyzedBranchSha,
      rawIssues: fetched.issues,
      preferredRule: strFlag(flags, 'preferred-rule'),
      preferredFile: strFlag(flags, 'preferred-file'),
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (command === 'run' || command === 'resume') {
    refuseFlags(flags, UNSUPPORTED_RUN_FLAGS);
    const runId = strFlag(flags, 'run-id');
    if (command === 'resume' && !runId) {
      throw new Error('resume requires --run-id <id>');
    }
    const options = crewOptions(flags, { stateDirName: '.nightwatch', budgetUsd: 1.0 });
    await runShift({
      ...options,
      shiftId: runId,
      budgetUsd: numFlag(flags, 'max-budget-usd') ?? options.budgetUsd,
      perSessionCapUsd: numFlag(flags, 'reserve-usd') ?? options.perSessionCapUsd,
      attemptTimeoutSec: numFlag(flags, 'timeout-sec') ?? options.attemptTimeoutSec,
      maxTasks: 1,
    });
    return;
  }

  if (command === 'replay') {
    const stateDir = strFlag(flags, 'state-dir') ?? path.resolve(process.cwd(), '.nightwatch');
    const runId = strFlag(flags, 'run-id');
    if (!runId) {
      throw new Error('replay requires --run-id <id>');
    }
    const result = await replayStoredRun(stateDir, runId);
    console.log(JSON.stringify(result, null, 2));
    if (result.replay.differentialVerdict !== 'fixed' || !result.receiptVerification.valid) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'inspect') {
    const stateDir = strFlag(flags, 'state-dir') ?? path.resolve(process.cwd(), '.nightwatch');
    const runId = strFlag(flags, 'run-id');
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    const omega = await OmegaCheckpointEngine.open(stateDir);
    try {
      if (!runId) {
        const receipts = ledger.listReceipts();
        const prs = ledger.listPrCandidates();
        const omegaRuns = await omega.listRuns();
        console.log(
          JSON.stringify(
            {
              journalMode: ledger.getJournalMode(),
              receiptsCount: receipts.length,
              prCandidatesCount: prs.length,
              omegaRunsCount: omegaRuns.length,
              receipts: receipts.map((r) => ({
                runId: r.runId,
                receiptId: r.receiptId,
                evidenceKind: inferLegacyEvidenceKind({
                  evidenceKind: r.evidenceKind,
                  findingId: r.findingId,
                }),
                baseCommit: r.baseCommit,
                headCommit: r.headCommit,
                verdict: r.differentialVerdict,
                baseReproducedDefect: r.baseReproducedDefect,
                prState: r.prState,
              })),
            },
            null,
            2,
          ),
        );
      } else {
        const omegaRec = await omega.findByNightwatchRunId(runId);
        const receipt = ledger.getReceiptByRun(runId);
        const spend = ledger.getSpendSummary(runId);
        const replays = ledger.listReplays(runId);
        console.log(
          JSON.stringify(
            {
              runId,
              journalMode: ledger.getJournalMode(),
              omegaStatus: omegaRec?.status,
              omegaCheckpoints: omegaRec?.checkpoints.map((c) => c.reason) ?? [],
              spend,
              receipt,
              replaysCount: replays.length,
            },
            null,
            2,
          ),
        );
      }
    } finally {
      ledger.close();
      omega.close();
    }
    return;
  }

  if (command === 'flaky-scan') {
    const repoRoot = path.resolve(strFlag(flags, 'repo') ?? path.resolve(process.cwd(), '..', 'umami-reference'));
    const suitesRaw = strFlag(flags, 'suites');
    const suites = suitesRaw
      ? suitesRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : [...DEFAULT_UMAMI_FLAKY_CANDIDATE_SUITES].filter((s) => fs.existsSync(path.join(repoRoot, s)));
    const runs = numFlag(flags, 'runs') ?? DEFAULT_FLAKY_DETECTION_RUNS;
    const tzRaw = strFlag(flags, 'tz-variants');
    const tzVariants = tzRaw
      ? tzRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    const { execFileSync } = await import('node:child_process');
    const { resolveExecutable } = await import('./executable-resolver.js');
    const baseCommit = execFileSync(resolveExecutable('git'), ['-C', repoRoot, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    const registry = new ProcessTreeRegistry();
    const results = [];
    for (const suiteFile of suites) {
      const detection = await detectFlakySuite({
        repoRoot,
        baseCommit,
        suiteFile,
        runs,
        tzVariants,
        processRegistry: registry,
      });
      const diagnosis = await diagnoseFlakySuite({
        repoRoot,
        detection,
        processRegistry: registry,
      });
      const rerunStatistics = buildRerunStatisticsEvidence({
        detection,
        diagnosis,
        candidateRuns: 0,
        candidateFailures: 0,
        diagnosisOnly: !diagnosis.repairEligible,
      });
      results.push({
        suiteFile,
        detection,
        diagnosis,
        rerunStatistics,
        diagnosisMarkdown: renderFlakyDiagnosisMarkdown(detection, diagnosis, rerunStatistics),
      });
    }
    const payload = { scannedAt: new Date().toISOString(), repoRoot, baseCommit, runs, results };
    const outPath = strFlag(flags, 'out');
    if (outPath) {
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(path.resolve(outPath), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    }
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  if (command === 'shift') {
    refuseFlags(flags, UNSUPPORTED_SHIFT_FLAGS);
    await runShift(crewOptions(flags, { stateDirName: '.nightwatch-shift', budgetUsd: 3.0 }));
    return;
  }

  if (command === 'export-crew') {
    const stateDir = strFlag(flags, 'state-dir');
    const runsDir = strFlag(flags, 'runs-dir');
    if (!stateDir || !runsDir) {
      throw new Error('export-crew requires --state-dir <path> and --runs-dir <path>');
    }
    const notesPath = strFlag(flags, 'review-notes');
    const rebuilt = await rebuildCrewExport({
      stateDir,
      runsDir,
      capUsd: numFlag(flags, 'shift-cap-usd'),
      ...(notesPath ? { reviewNotes: parseReviewNotes(JSON.parse(fs.readFileSync(notesPath, 'utf8'))) } : {}),
    });
    console.log(
      JSON.stringify(
        {
          writtenPaths: rebuilt.writtenPaths,
          shiftSummary: rebuilt.data.shiftSummary,
          timeAccounting: rebuilt.data.timeAccounting,
          recoveryProofPassed: rebuilt.recoveryProof?.passed ?? null,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === 'morning') {
    const stateDir = strFlag(flags, 'state-dir') ?? path.resolve(process.cwd(), '.nightwatch');
    const extraRaw = strFlag(flags, 'extra-state-dir');
    const extraStateDirs = extraRaw
      ? extraRaw
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : undefined;
    const exported = await exportMorningReportArtifacts({
      stateDir,
      extraStateDirs,
      scoutRankingPath: strFlag(flags, 'scout-ranking'),
      shiftBudgetCapUsd: numFlag(flags, 'shift-cap-usd'),
      outPath: strFlag(flags, 'out'),
      jsonOutPath: strFlag(flags, 'json-out'),
    });
    console.log(
      JSON.stringify(
        {
          htmlPath: exported.htmlPath,
          jsonPath: exported.jsonPath,
          generatedAt: exported.data.generatedAt,
          shiftSummary: exported.data.shiftSummary,
          decisionQueueCount: exported.data.decisionQueue.length,
          rejectedAttemptsCount: exported.data.rejectedAttempts.length,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === 'drift') {
    const repo = strFlag(flags, 'repo');
    const stateDir = strFlag(flags, 'state-dir');
    const receipts = strFlag(flags, 'receipts');
    const upstreamUrl = strFlag(flags, 'upstream-url');
    const upstreamRef = strFlag(flags, 'upstream-ref');
    if (!repo || !stateDir || !receipts || !upstreamUrl || !upstreamRef) {
      throw new Error('drift requires --repo, --state-dir, --receipts, --upstream-url and --upstream-ref');
    }
    const result = await runDriftCommand({
      repo,
      stateDir,
      receiptDirs: receipts
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
      upstreamUrl,
      upstreamRef,
      maxSteps: numFlag(flags, 'max-steps'),
      prPrefixRepo: strFlag(flags, 'pr-prefix-repo'),
      sonarSettings: resolveSonarSettings(sonarFlags(flags)),
    });
    console.log(
      JSON.stringify(
        {
          checked: result.checked,
          totals: result.report.totals,
          subjects: result.report.entries.length,
          skipped: result.report.skipped.length,
          reportJsonPath: result.reportJsonPath,
          reportMarkdownPath: result.reportMarkdownPath,
          logPath: result.logPath,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === 'serve') {
    const stateDir = strFlag(flags, 'state-dir') ?? path.resolve(process.cwd(), '.nightwatch');
    const extraRaw = strFlag(flags, 'extra-state-dir');
    const extraStateDirs = extraRaw
      ? extraRaw
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : undefined;
    const port = numFlag(flags, 'port') ?? 4319;
    const handle = await startReportServer({
      stateDir,
      extraStateDirs,
      scoutRankingPath: strFlag(flags, 'scout-ranking'),
      shiftBudgetCapUsd: numFlag(flags, 'shift-cap-usd'),
      port,
    });
    console.log(`Nightwatch Replay 9AM Morning Report server listening at ${handle.baseUrl}`);
    process.on('SIGINT', async () => {
      await handle.close();
      process.exit(0);
    });
    process.on('SIGTERM', async () => {
      await handle.close();
      process.exit(0);
    });
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
