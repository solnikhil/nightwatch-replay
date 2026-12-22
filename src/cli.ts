#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCrewShift } from './crew/tools/shift.js';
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
import { runNightwatchPipeline } from './pipeline.js';
import { formatPreflightReportText, runPreflightChecks } from './preflight.js';
import {
  captureRecoverySnapshot,
  renderRecoveryProofMarkdown,
  runAutomatedRecoveryProof,
  verifyPostRecoveryInvariants,
  type RecoverySnapshot,
} from './recovery-proof.js';
import { replayStoredRun, startReportServer } from './report-server.js';
import { runOvernightShift } from './shift-runner.js';
import { fetchSonarOpenIssues, rankAllSonarIssues } from './sonar-scout.js';
import type { PipelineStage, PublishTargetMode, WorkLane } from './types.js';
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
    'max-attempts-per-turn',
    'max-task-failures',
    'task-timeout-sec',
    'attempt-timeout-sec',
    'max-model-requests',
    'backoff-base-ms',
    'backoff-max-ms',
    'heartbeat-interval-ms',
    'stop-file',
    'shift-id',
    'max-tasks',
    'source',
    'publish',
    'driver',
    'lanes',
    'lane-schedule',
    'flaky-suites',
    'flaky-runs',
    'flaky-candidate-runs',
    'sonar-host',
    'sonar-project',
    'sonar-branch',
    'scout-ranking',
    'github-repo',
    'github-base',
    'sonar-poll-attempts',
    'sonar-poll-interval-ms',
    'sonar-initial-delay-ms',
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
  for (const name of ['watch', 'crew', 'legacy', 'allow-promote-ready']) {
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
    const postRecovery = await captureRecoverySnapshot({
      stateDir,
      phase: 'post_recovery',
      githubPublishRepo: githubRepo,
    });
    const mode = strFlag(flags, 'mode') === 'automated_taskkill' ? 'automated_taskkill' : 'manual_reboot';
    const proof = verifyPostRecoveryInvariants({
      mode,
      preKill,
      postKill,
      postRecovery,
    });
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
    });
    console.log(JSON.stringify(proof, null, 2));
    if (!proof.passed) {
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`Unknown recovery-proof subcommand: ${sub} (expected run|snapshot|verify)`);
}

async function main(): Promise<void> {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));

  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(`Nightwatch Replay CLI

Commands:
  run            --repo <path> --state-dir <path> [--run-id <id>] [--driver tirion|deterministic_test_patch]
                 [--max-budget-usd 1.0] [--max-attempts 2] [--max-model-requests 12] [--timeout-sec 120]
                 [--tirion-model claude-haiku-4-5-20251001] [--stop-after <stage>]
                 [--source sonarcloud|local_static] [--publish local|github]
                 [--sonar-host <url>] [--sonar-project <key>] [--sonar-branch <branch>]
                 [--github-repo <owner/repo>] [--github-base <branch>] [--github-reconcile-only]
                 [--sonar-poll-attempts <n>] [--sonar-poll-interval-ms <ms>]
                 [--preferred-rule <ruleId>] [--preferred-file <path>] [--allow-promote-ready]
  resume         --repo <path> --state-dir <path> --run-id <id> [same options as run]
  replay         --state-dir <path> --run-id <id>
  inspect        --state-dir <path> [--run-id <id>]
  scout          --repo <path> [--sonar-host <url>] [--sonar-project <key>] [--sonar-branch <branch>]
  preflight      --repo <path> --state-dir <path> [--duration 6h] [--budget-usd 8] [--per-session-cap-usd 0.35]
                 [--publish local|github] [--github-repo <owner/repo>] [--sonar-host <url>]
                 [--sonar-project <key>] [--sonar-branch <branch>] [--tirion-provider-profile claude_code]
                 [--allow-existing-state] [--json]
  drift          --repo <checkout> --state-dir <dir> --receipts <dir>[,<dir>...] --upstream-url <url>
                 --upstream-ref <branch> [--max-steps N] [--pr-prefix-repo owner/name]
  e2e            [--repo <path>] [--out-dir <path>] [--skip-live-sonar]
  recovery-proof <run|snapshot|verify> --state-dir <path>
                 [--min-kill-delay-min 30 --max-kill-delay-min 300] [--min-kill-delay-sec 5 --max-kill-delay-sec 20]
                 [--kills 1|2] [shift or verification options]
  shift          --repo <path> --state-dir <path> --duration <1h|30m|...> --budget-usd <usd>
                 [--per-session-cap-usd 0.35] [--publish local|github] [--lanes sonar,lane-a,lane-b|all]
                 [--lane-schedule interleaved|priority] [--flaky-suites <s1,s2>] [--flaky-runs 20]
                 [--flaky-candidate-runs 20] [--max-attempts-per-turn 1] [--max-task-failures 2]
                 [--task-timeout-sec 420] [--attempt-timeout-sec 120] [--max-model-requests 12]
                 [--backoff-base-ms 15000] [--backoff-max-ms 300000] [--heartbeat-interval-ms 15000]
                 [--stop-file <path>] [--shift-id <id>] [--max-tasks <n>]
                 [--receipts <dir>[,<dir>...] --upstream-url <url> --upstream-ref <branch>]  drift lane in the shift
                 [--legacy] [--watch [--watch-interval-min 15] [--watch-round-runs 5]] [--runs-dir <dir>]
                 [--source sonarcloud|local_static] [--sonar-host <url>] [--sonar-project <key>]
                 [--sonar-branch <branch>] [--scout-ranking <path>] [--github-repo <owner/repo>]
                 [--github-base <branch>] [--sonar-poll-attempts <n>] [--sonar-poll-interval-ms <ms>]
                 [--sonar-initial-delay-ms <ms>] [--tirion-model claude-haiku-4-5-20251001]
  flaky-scan     --repo <path> [--suites <s1,s2>] [--runs 20] [--tz-variants <tz1,tz2>] [--out <jsonPath>]
  morning        --state-dir <path> [--extra-state-dir <p1,p2>] [--scout-ranking <path>]
                 [--out <htmlPath>] [--json-out <jsonPath>] [--shift-cap-usd <usd>]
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
      sonarHostUrl: strFlag(flags, 'sonar-host') ?? 'https://sonarcloud.io',
      sonarProjectKey: strFlag(flags, 'sonar-project') ?? 'solnikhil_umami',
      sonarBranch: strFlag(flags, 'sonar-branch') ?? 'master',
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
    const hostUrl = (strFlag(flags, 'sonar-host') ?? 'https://sonarcloud.io').replace(/\/$/, '');
    const projectKey = strFlag(flags, 'sonar-project') ?? 'solnikhil_umami';
    const branchFlag = strFlag(flags, 'sonar-branch');
    const fetched = await fetchSonarOpenIssues({
      hostUrl,
      projectKey,
      branch: branchFlag,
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
    const repoRoot = strFlag(flags, 'repo') ?? path.resolve(process.cwd(), '..', 'umami-reference');
    const stateDir = strFlag(flags, 'state-dir') ?? path.resolve(process.cwd(), '.nightwatch');
    const runId = strFlag(flags, 'run-id');
    if (command === 'resume' && !runId) {
      throw new Error('resume requires --run-id <id>');
    }

    const githubRepo = strFlag(flags, 'github-repo');
    const publishMode = parsePublishModeFlag(flags, githubRepo);

    const driverRaw = strFlag(flags, 'driver');
    const repairDriver =
      driverRaw === 'deterministic_test_patch' ? 'deterministic_test_patch' : 'tirion';

    const delayStage = strFlag(flags, 'delay-stage') as PipelineStage | undefined;
    const delayMs = numFlag(flags, 'delay-ms');
    const stageDelayMs =
      delayStage && delayMs ? { [delayStage]: delayMs } : undefined;

    const summary = await runNightwatchPipeline({
      repoRoot,
      stateDir,
      runId,
      maxBudgetUsd: numFlag(flags, 'max-budget-usd'),
      perAttemptReserveUsd: numFlag(flags, 'reserve-usd'),
      maxAttempts: numFlag(flags, 'max-attempts'),
      maxModelRequests: numFlag(flags, 'max-model-requests'),
      attemptTimeoutSec: numFlag(flags, 'timeout-sec'),
      tirionModel: strFlag(flags, 'tirion-model'),
      tirionProviderProfile: strFlag(flags, 'tirion-provider-profile'),
      repairDriver,
      stopAfterStage: strFlag(flags, 'stop-after') as PipelineStage | undefined,
      stageDelayMs,
      findingSource: strFlag(flags, 'source') as 'sonarcloud' | 'local_static' | undefined,
      publishMode,
      sonarHostUrl: strFlag(flags, 'sonar-host'),
      sonarProjectKey: strFlag(flags, 'sonar-project'),
      sonarBranch: strFlag(flags, 'sonar-branch'),
      githubPublishRepo: publishMode === 'local' ? undefined : githubRepo,
      githubBaseBranch: strFlag(flags, 'github-base'),
      githubReconcileOnly: Boolean(flags['github-reconcile-only']),
      sonarPollAttempts: numFlag(flags, 'sonar-poll-attempts'),
      sonarPollIntervalMs: numFlag(flags, 'sonar-poll-interval-ms'),
      preferredSonarRule: strFlag(flags, 'preferred-rule'),
      preferredTargetFile: strFlag(flags, 'preferred-file'),
      allowPromoteReady: Boolean(flags['allow-promote-ready']),
    });

    const min = summary.evidence?.minimization;
    const minStatus = min ? (min.status ?? (min.strategy === 'not_applicable' ? 'not_applicable' : 'minimized')) : null;
    const evidenceKind =
      summary.receipt?.evidenceKind ??
      summary.replay?.evidenceKind ??
      summary.evidence?.evidenceKind ??
      null;

    console.log(
      JSON.stringify(
        {
          runId: summary.runId,
          omegaRunId: summary.omegaRunId,
          status: summary.status,
          resumedFromStage: summary.resumedFromStage,
          completedStages: summary.completedStages,
          baseCommit: summary.analysis?.baseCommit,
          headCommit: summary.repair?.headCommit,
          evidenceKind,
          differentialVerdict: summary.replay?.differentialVerdict,
          baseReproducedDefect: summary.receipt?.baseReproducedDefect ?? null,
          sonarStatus: summary.sonar?.status,
          prState: summary.prCandidate?.prState,
          prCreatedNew: summary.prCandidate?.createdNew,
          receiptId: summary.receipt?.receiptId,
          receiptDigest: summary.receipt?.receiptDigest,
          omegaProofReceiptId: summary.receipt?.omegaProofReceiptId,
          reportHtmlPath: summary.reportHtmlPath,
          findingSource: summary.analysis?.source,
          findingId: summary.analysis?.selectedFinding.findingId,
          ruleId: summary.analysis?.selectedFinding.ruleId,
          sonarIssueKey: summary.analysis?.selectedFinding.sonarIssueKey,
          minimizationStatus: minStatus,
          minimizationMinimalInput: minStatus === 'minimized' ? min?.minimalInput ?? null : null,
          publishMode: summary.prCandidate?.publishMode,
          prNumber: summary.prCandidate?.prNumber,
          prUrl: summary.prCandidate?.prUrl,
          prReconciled: summary.prCandidate?.reconciled,
          sonarCommitBound: summary.sonar?.commitBound,
          sonarAnalyzedCommitSha: summary.sonar?.analyzedCommitSha,
        },
        null,
        2,
      ),
    );
    if (summary.status === 'failed') {
      process.exitCode = 1;
    }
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
    const repoRoot = strFlag(flags, 'repo') ?? path.resolve(process.cwd(), '..', 'umami-reference');
    const stateDir = strFlag(flags, 'state-dir') ?? path.resolve(process.cwd(), '.nightwatch-shift');
    const duration = strFlag(flags, 'duration') ?? '1h';
    const budgetUsd = numFlag(flags, 'budget-usd') ?? 3.0;
    const githubRepo = strFlag(flags, 'github-repo');
    const publishMode = parsePublishModeFlag(flags, githubRepo);
    const driverRaw = strFlag(flags, 'driver');
    const repairDriver =
      driverRaw === 'deterministic_test_patch' ? 'deterministic_test_patch' : 'tirion';
    const lanes = parseWorkLanesFlag(strFlag(flags, 'lanes'));
    const flakySuitesRaw = strFlag(flags, 'flaky-suites');
    const flakySuites = flakySuitesRaw
      ? flakySuitesRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    const laneScheduleRaw = strFlag(flags, 'lane-schedule');
    const laneSchedule = laneScheduleRaw === 'priority' ? 'priority' : 'interleaved';

    recordSpawnedPids(path.resolve(stateDir));
    // The crew is the default; --legacy is the escape hatch until the old core is deleted.
    if (flags['crew'] && flags['legacy']) throw new Error('--crew and --legacy cannot be combined');
    if (!flags['legacy']) {
      // Refuse rather than silently ignore a setting the crew does not have.
      const legacyOnly = ['max-attempts-per-turn', 'max-task-failures', 'task-timeout-sec', 'backoff-base-ms', 'backoff-max-ms', 'sonar-initial-delay-ms', 'lane-schedule', 'source'];
      const refused = legacyOnly.filter((name) => flags[name] !== undefined);
      if (refused.length > 0) throw new Error(`${refused.map((n) => `--${n}`).join(', ')}: not supported by the crew shift (use --legacy)`);
      // The crew Publisher writes (push, PR body, ready); refuse rather than ignore a read-only request.
      if (flags['github-reconcile-only']) throw new Error('--github-reconcile-only is not supported by the crew shift');
      const crew = await runCrewShift({
        repoRoot,
        stateDir,
        duration,
        budgetUsd,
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
        sonarHostUrl: strFlag(flags, 'sonar-host'),
        sonarProjectKey: strFlag(flags, 'sonar-project'),
        sonarBranch: strFlag(flags, 'sonar-branch'),
        scoutRankingPath: strFlag(flags, 'scout-ranking'),
        sonarPollAttempts: numFlag(flags, 'sonar-poll-attempts'),
        sonarPollIntervalMs: numFlag(flags, 'sonar-poll-interval-ms'),
        tirionModel: strFlag(flags, 'tirion-model'),
        tirionProviderProfile: strFlag(flags, 'tirion-provider-profile'),
        repairDriver,
        allowFixtureSmokeMode: Boolean(flags['allow-fixture-smoke']),
        lanes,
        flakySuites,
        flakyRuns: numFlag(flags, 'flaky-runs'),
        flakyCandidateRuns: numFlag(flags, 'flaky-candidate-runs'),
        preferredSonarRule: strFlag(flags, 'preferred-rule'),
        preferredTargetFile: strFlag(flags, 'preferred-file'),
      });
      console.log(JSON.stringify(crew, null, 2));
      return;
    }

    const result = await runOvernightShift({
      repoRoot,
      stateDir,
      duration,
      budgetUsd,
      shiftId: strFlag(flags, 'shift-id'),
      perSessionCapUsd: numFlag(flags, 'per-session-cap-usd'),
      maxAttemptsPerTurn: numFlag(flags, 'max-attempts-per-turn'),
      maxTaskFailures: numFlag(flags, 'max-task-failures'),
      maxModelRequests: numFlag(flags, 'max-model-requests'),
      attemptTimeoutSec: numFlag(flags, 'attempt-timeout-sec'),
      taskTimeoutSec: numFlag(flags, 'task-timeout-sec'),
      backoffBaseMs: numFlag(flags, 'backoff-base-ms'),
      backoffMaxMs: numFlag(flags, 'backoff-max-ms'),
      heartbeatIntervalMs: numFlag(flags, 'heartbeat-interval-ms'),
      stopFilePath: strFlag(flags, 'stop-file'),
      findingSource: strFlag(flags, 'source') as 'sonarcloud' | 'local_static' | undefined,
      publishMode,
      sonarHostUrl: strFlag(flags, 'sonar-host'),
      sonarProjectKey: strFlag(flags, 'sonar-project'),
      sonarBranch: strFlag(flags, 'sonar-branch'),
      scoutRankingPath: strFlag(flags, 'scout-ranking'),
      githubPublishRepo: publishMode === 'local' ? undefined : githubRepo,
      githubBaseBranch: strFlag(flags, 'github-base'),
      sonarPollAttempts: numFlag(flags, 'sonar-poll-attempts'),
      sonarPollIntervalMs: numFlag(flags, 'sonar-poll-interval-ms'),
      sonarInitialDelayMs: numFlag(flags, 'sonar-initial-delay-ms'),
      tirionModel: strFlag(flags, 'tirion-model'),
      tirionProviderProfile: strFlag(flags, 'tirion-provider-profile'),
      repairDriver,
      allowFixtureSmokeMode: Boolean(flags['allow-fixture-smoke']),
      lanes,
      laneSchedule,
      flakySuites,
      flakyRuns: numFlag(flags, 'flaky-runs'),
      flakyCandidateRuns: numFlag(flags, 'flaky-candidate-runs'),
      preferredSonarRule: strFlag(flags, 'preferred-rule'),
      preferredTargetFile: strFlag(flags, 'preferred-file'),
      maxTasks: numFlag(flags, 'max-tasks'),
      watchRoundRuns: numFlag(flags, 'watch-round-runs'),
      ...driftWatchFlags(flags),
    });

    console.log(JSON.stringify(result, null, 2));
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

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
