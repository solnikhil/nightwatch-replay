#!/usr/bin/env node
import path from 'node:path';
import { NightwatchLedgerStore } from './ledger-store.js';
import { exportMorningReportArtifacts } from './morning-report-html.js';
import { OmegaCheckpointEngine } from './omega-checkpoints.js';
import { runNightwatchPipeline } from './pipeline.js';
import { replayStoredRun, startReportServer } from './report-server.js';
import { runOvernightShift } from './shift-runner.js';
import { fetchSonarOpenIssues, rankAllSonarIssues } from './sonar-scout.js';
import type { PipelineStage } from './types.js';

function parseArgs(argv: string[]): { command: string; flags: Record<string, string | boolean> } {
  const [command = 'help', ...rest] = argv;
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
    }
  }
  return { command, flags };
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

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(`Nightwatch Replay CLI

Commands:
  run      --repo <path> --state-dir <path> [--run-id <id>] [--driver tirion|deterministic_test_patch]
           [--max-budget-usd 1.0] [--max-attempts 2] [--max-model-requests 12] [--timeout-sec 120]
           [--tirion-model claude-haiku-4-5-20251001] [--stop-after <stage>]
           [--source sonarcloud|local_static] [--sonar-host <url>] [--sonar-project <key>] [--sonar-branch <branch>]
           [--github-repo <owner/repo>] [--github-base <branch>] [--github-reconcile-only] [--sonar-poll-attempts <n>] [--sonar-poll-interval-ms <ms>]
           [--preferred-rule <ruleId>] [--preferred-file <path>] [--allow-promote-ready]
  resume   --repo <path> --state-dir <path> --run-id <id> [--driver tirion|deterministic_test_patch]
           [--source sonarcloud|local_static] [--sonar-host <url>] [--sonar-project <key>] [--sonar-branch <branch>]
           [--github-repo <owner/repo>] [--github-base <branch>] [--github-reconcile-only] [--sonar-poll-attempts <n>] [--sonar-poll-interval-ms <ms>]
           [--preferred-rule <ruleId>] [--preferred-file <path>] [--allow-promote-ready]
  replay   --state-dir <path> --run-id <id>
  inspect  --state-dir <path> --run-id <id>
  scout    --repo <path> [--sonar-host <url>] [--sonar-project <key>] [--sonar-branch <branch>]
  shift    --repo <path> --state-dir <path> --duration <1h|30m|...> --budget-usd <usd>
           [--per-session-cap-usd 0.35] [--max-attempts-per-turn 1] [--max-task-failures 2]
           [--task-timeout-sec 420] [--attempt-timeout-sec 120] [--max-model-requests 12]
           [--backoff-base-ms 15000] [--backoff-max-ms 300000] [--heartbeat-interval-ms 15000]
           [--stop-file <path>] [--shift-id <id>] [--max-tasks <n>]
           [--source sonarcloud|local_static] [--sonar-host <url>] [--sonar-project <key>] [--sonar-branch <branch>]
           [--scout-ranking <path>] [--github-repo <owner/repo>] [--github-base <branch>]
           [--sonar-poll-attempts <n>] [--sonar-poll-interval-ms <ms>] [--sonar-initial-delay-ms <ms>]
           [--tirion-model claude-haiku-4-5-20251001] [--driver tirion|deterministic_test_patch]
  morning  --state-dir <path> [--extra-state-dir <p1,p2>] [--scout-ranking <path>] [--out <htmlPath>] [--json-out <jsonPath>] [--shift-cap-usd <usd>]
  serve    --state-dir <path> [--extra-state-dir <p1,p2>] [--scout-ranking <path>] [--shift-cap-usd <usd>] [--port 4319]
`);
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
      sonarHostUrl: strFlag(flags, 'sonar-host'),
      sonarProjectKey: strFlag(flags, 'sonar-project'),
      sonarBranch: strFlag(flags, 'sonar-branch'),
      githubPublishRepo: strFlag(flags, 'github-repo'),
      githubBaseBranch: strFlag(flags, 'github-base'),
      githubReconcileOnly: Boolean(flags['github-reconcile-only']),
      sonarPollAttempts: numFlag(flags, 'sonar-poll-attempts'),
      sonarPollIntervalMs: numFlag(flags, 'sonar-poll-interval-ms'),
      preferredSonarRule: strFlag(flags, 'preferred-rule'),
      preferredTargetFile: strFlag(flags, 'preferred-file'),
      allowPromoteReady: Boolean(flags['allow-promote-ready']),
    });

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
          differentialVerdict: summary.replay?.differentialVerdict,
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
          minimizationMinimalInput: summary.evidence?.minimization?.minimalInput,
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
                baseCommit: r.baseCommit,
                headCommit: r.headCommit,
                verdict: r.differentialVerdict,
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

  if (command === 'shift') {
    const repoRoot = strFlag(flags, 'repo') ?? path.resolve(process.cwd(), '..', 'umami-reference');
    const stateDir = strFlag(flags, 'state-dir') ?? path.resolve(process.cwd(), '.nightwatch-shift');
    const duration = strFlag(flags, 'duration') ?? '1h';
    const budgetUsd = numFlag(flags, 'budget-usd') ?? 3.0;
    const driverRaw = strFlag(flags, 'driver');
    const repairDriver =
      driverRaw === 'deterministic_test_patch' ? 'deterministic_test_patch' : 'tirion';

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
      sonarHostUrl: strFlag(flags, 'sonar-host'),
      sonarProjectKey: strFlag(flags, 'sonar-project'),
      sonarBranch: strFlag(flags, 'sonar-branch'),
      scoutRankingPath: strFlag(flags, 'scout-ranking'),
      githubPublishRepo: strFlag(flags, 'github-repo'),
      githubBaseBranch: strFlag(flags, 'github-base'),
      sonarPollAttempts: numFlag(flags, 'sonar-poll-attempts'),
      sonarPollIntervalMs: numFlag(flags, 'sonar-poll-interval-ms'),
      sonarInitialDelayMs: numFlag(flags, 'sonar-initial-delay-ms'),
      tirionModel: strFlag(flags, 'tirion-model'),
      tirionProviderProfile: strFlag(flags, 'tirion-provider-profile'),
      repairDriver,
      preferredSonarRule: strFlag(flags, 'preferred-rule'),
      preferredTargetFile: strFlag(flags, 'preferred-file'),
      maxTasks: numFlag(flags, 'max-tasks'),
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
