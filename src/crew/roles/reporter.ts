/** Reporter projects recorded state into artifacts. It does not run checks or use any role's tools. */
import fs from 'node:fs';
import path from 'node:path';
import { FileAgentMailboxStore, type AgentMailboxDelivery } from '@future-agi/omega-core';
import { redactSecrets } from '../../isolation.js';
import { buildMorningReport, sanitizeMorningReportForExport, type MorningReportData, type RecoveryEventSummary } from '../../morning-report.js';
import { renderMorningReportHtml } from '../../morning-report-html.js';
import {
  renderRecoveryProofMarkdown,
  reverifySavedRecoveryProof,
  sanitizeRecoveryProofForExport,
  type RecoveryProofVerification,
} from '../../recovery-proof.js';
import { exportRunsDir } from '../../runs-export.js';
import type { TimeAccounting } from '../../watch-shift.js';
import { formatDurationCompact, readCrewRuntime, timeSummary, watcherSummary, type WatcherActivity } from '../report-runtime.js';
import { writeAtomic } from '../atomic.js';
import { countTornReservations, type BudgetRow, type CrewBudget } from '../budget.js';
import type { StopReason } from '../controller.js';
import { describeRun } from '../honest.js';
import { CrewJournal } from '../journal.js';
import { PauseStore, type Pause } from '../limits.js';
import type { CrewMailbox } from '../mailbox.js';
import { failureHeadline, type MorningAttention, type ReviewNote } from '../../morning-attention.js';
import { MessageError, validateMessage, type CrewMessage } from '../messages.js';
import { isPrOutcome, reportPrs, type CrewPrActivity, type PublishedPr } from '../report-prs.js';
import { readRunLogEvents } from '../runlog.js';
import { SonarGateStore } from '../sonar-gates.js';
import { WaitStore, type TerminalDecision } from './publisher.js';
import type { JobRecord } from './role.js';
import { FLAKY_DIAGNOSIS_STEP } from './scout.js';

interface Handoff {
  readonly at: string;
  readonly from: string;
  readonly to: string;
  readonly kind: string;
  readonly attempt: number;
  readonly commit?: string;
  readonly why: string;
  readonly detail?: string;
  readonly status: string;
  readonly acknowledgement?: string;
}

export interface CrewActivity {
  readonly runId: string;
  readonly ended: StopReason | 'unknown';
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  readonly endedAtMs?: number;
  readonly repairWindow?: {
    readonly startedAt: string | null;
    readonly endedAt: string | null;
    readonly durationMs: number | null;
  };
  readonly recoveries?: {
    readonly totalCount: number;
    readonly controllerRestartCount: number;
    readonly crashRecoveryCount: number;
    readonly explainedRestartCount: number;
    readonly summaryLine: string;
    readonly events: readonly RecoveryEventSummary[];
  };
  readonly problems: readonly { readonly kind: string; readonly target: string; readonly reason: string }[];
  readonly jobs: readonly {
    readonly jobId: string;
    readonly title?: string;
    readonly handoffs: readonly Handoff[];
    readonly journal: Awaited<ReturnType<CrewJournal['records']>>;
  }[];
  readonly prs: readonly CrewPrActivity[];
  readonly time?: TimeAccounting;
  readonly watcher?: WatcherActivity;
  readonly pauses: readonly Pause[];
  readonly budget: { readonly capUsd: number; readonly committedUsd: number; readonly unsettled: number };
}

export interface ReporterInput {
  readonly stateDir: string;
  readonly runId: string;
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  readonly endedAtMs?: number;
  /** `unknown` when the log holds no stop event, so the run may have been cut off. */
  readonly ended: StopReason | 'unknown';
  readonly capUsd: number;
  readonly reviewNotes?: readonly ReviewNote[];
  readonly mailbox: Pick<CrewMailbox, 'deliveries'>;
  readonly journal: Pick<CrewJournal, 'records' | 'result'>;
  readonly budget: Pick<CrewBudget, 'committedUsd' | 'unsettled'>;
  readonly pauses: Pick<PauseStore, 'history'>;
  readonly waits: Pick<WaitStore, 'all'>;
}

function decode(delivery: AgentMailboxDelivery) {
  try {
    return { delivery, message: validateMessage(delivery.message.content) };
  } catch (error) {
    if (error instanceof MessageError) return undefined;
    throw error;
  }
}

function details(message: CrewMessage): string | undefined {
  if (message.kind === 'verified') {
    return [describeRun('public tests', message.publicTests), describeRun('additive tests', message.additiveTests)].join('; ');
  }
  if (message.kind === 'pr_ready' && message.draft) return 'ready for review, left as draft';
  if ('reason' in message) return message.reason;
  return undefined;
}

function handoff(delivery: AgentMailboxDelivery, message: CrewMessage): Handoff {
  const { kind, attempt, commit } = message;
  const { from, to, metadata } = delivery.message;
  const detail = details(message);
  const why = metadata?.['why'];
  return {
    at: delivery.createdAt, from: from.id, to: to.id, kind, attempt, commit, detail,
    why: typeof why === 'string' ? why : detail ?? 'not recorded',
    status: delivery.status, acknowledgement: delivery.acknowledgement?.summary,
  };
}

async function readJournal<T>(input: ReporterInput, jobId: string, stepId: string): Promise<T | undefined> {
  const result = await input.journal.result<{ json: string }>(jobId, stepId);
  return result ? JSON.parse(result.json) as T : undefined;
}

function problemFrom(message: CrewMessage, from: string): CrewActivity['problems'][number] | undefined {
  const blockedBeforePr = message.kind === 'pr_blocked' && message.pr === 0;
  if (message.kind !== 'needs_human' && message.kind !== 'fix_failed' && !blockedBeforePr) return undefined;
  const kind = message.kind === 'needs_human' && from === 'watcher' ? 'drift_alarm' : message.kind;
  return { kind, target: message.jobId, reason: message.reason };
}

function collectDeliveries(deliveries: AgentMailboxDelivery[]) {
  const problems: CrewActivity['problems'][number][] = [];
  const byJob = new Map<string, Handoff[]>();
  const outcomes = [];
  const verified = [];
  for (const delivery of deliveries.sort((a, b) => a.sequence - b.sequence)) {
    const decoded = decode(delivery);
    if (!decoded || decoded.message.kind === 'tick') continue;
    const { message } = decoded;
    const trail = byJob.get(message.jobId) ?? [];
    trail.push(handoff(delivery, message));
    byJob.set(message.jobId, trail);
    if (isPrOutcome(message)) outcomes.push({ at: delivery.createdAt, message });
    if (message.kind === 'verified') verified.push(message);
    const problem = problemFrom(message, delivery.message.from.id);
    if (problem) problems.push(problem);
  }
  return { problems, byJob, outcomes, verified };
}

async function readActivity(input: ReporterInput): Promise<CrewActivity> {
  const [deliveries, journal] = await Promise.all([input.mailbox.deliveries(), input.journal.records()]);
  const { problems, byJob, outcomes, verified } = collectDeliveries(deliveries);
  const jobs = new Map<string, JobRecord>();
  for (const row of journal) {
    if (row.stepId !== 'job' || row.status !== 'succeeded') continue;
    const job = await readJournal<JobRecord & { runId?: string }>(input, row.jobId, 'job');
    if (!job || (job.runId !== input.runId && !byJob.has(row.jobId))) continue;
    jobs.set(row.jobId, job);
    if (!byJob.has(row.jobId)) byJob.set(row.jobId, []);
  }
  const publishedRows = journal.filter((row) => row.stepId === 'published' && byJob.has(row.jobId))
    .sort((a, b) => a.at.localeCompare(b.at));
  const published = (await Promise.all(publishedRows.map(async ({ jobId, stepId }) => {
    const pr = await readJournal<Omit<PublishedPr, 'jobId'>>(input, jobId, stepId);
    return pr ? { ...pr, jobId } : undefined;
  }))).filter((pr) => pr !== undefined);
  const decisions = (await Promise.all(journal.filter((row) => row.stepId.startsWith('sonar-decision:') && byJob.has(row.jobId))
    .map(({ jobId, stepId }) => readJournal<TerminalDecision>(input, jobId, stepId)))).filter((row) => row !== undefined);
  const waits = Object.values(input.waits.all()).filter((wait) => byJob.has(wait.message.jobId));
  const prs = reportPrs({ published, outcomes, waits, verified, decisions }, new SonarGateStore(input.stateDir));
  for (const pr of prs) {
    if (pr.state === 'pr_blocked') problems.push({ kind: pr.state, target: `PR #${pr.pr}`, reason: pr.reason });
  }
  const runtime = readCrewRuntime(input.stateDir, input.runId);
  const activeWaits = new Set(waits.map((w) => w.message.jobId));
  const jobActivity = [...byJob].map(([jobId, handoffs]) => {
    const steps = journal.filter((row) => row.jobId === jobId).sort((a, b) => a.at.localeCompare(b.at));
    const terminal = handoffs.some((h) => ['fix_failed', 'needs_human', 'pr_ready', 'pr_blocked', 'not_reproduced'].includes(h.kind));
    const completedFlakyDiagnosis =
      jobId.startsWith('flaky-suite:') &&
      steps.some((row) => row.stepId === FLAKY_DIAGNOSIS_STEP && row.status === 'succeeded') &&
      steps.some((row) => row.stepId.startsWith('scout-batch:') && row.status === 'succeeded');
    if ((!terminal && !completedFlakyDiagnosis) || activeWaits.has(jobId)) {
      const last = runtime.lastSteps.get(jobId) ?? steps.at(-1)?.stepId ?? handoffs.at(-1)?.kind ?? 'none';
      const pending = handoffs.findLast((h) => h.status === 'claimed' || h.status === 'queued');
      const next = activeWaits.has(jobId) ? '; waiting for SonarQube' : pending ? `; ${pending.to} ${pending.kind} (${pending.status})` : '';
      problems.push({ kind: 'unfinished_job', target: jobId, reason: `last step: ${last}${next}` });
    }
    return { jobId, title: jobs.get(jobId)?.finding.title, handoffs, journal: steps };
  });
  const unsettled = input.budget.unsettled();
  if (unsettled.length) problems.push({ kind: 'unsettled_spend', target: 'budget',
    reason: `${unsettled.length} unsettled reservations ($${unsettled.reduce((sum, r) => sum + r.usd, 0).toFixed(2)} charged at their reserved amounts)` });
  const overrun = (input.endedAtMs ?? input.deadlineMs) - input.deadlineMs;
  if (overrun > 0) problems.push({ kind: 'deadline_overrun', target: 'run', reason: `stopped ${overrun} ms after deadline` });
  if (!verified.length) problems.push({ kind: 'no_fix_completed', target: 'run', reason: 'no fix passed verification' });
  return {
    runId: input.runId, ended: input.ended, startedAtMs: input.startedAtMs, deadlineMs: input.deadlineMs,
    endedAtMs: input.endedAtMs, problems, jobs: jobActivity, prs, time: runtime.time, watcher: runtime.watcher,
    pauses: input.pauses.history().filter((pause) => pause.notBefore >= input.startedAtMs),
    budget: { capUsd: input.capUsd, committedUsd: input.budget.committedUsd(), unsettled: unsettled.length },
  };
}

const ANSI = new RegExp(`${String.fromCodePoint(27)}\\[[\\d;]*m`, 'g');
/** Test output is recorded with terminal colours, which are noise in a report. */
const withoutAnsi = (text: string): string => text.replace(ANSI, '');

const inline = (text: string) => text.replace(/\s+/g, ' ').trim();

export interface ProblemGroup {
  readonly kind: string;
  readonly target: string;
  readonly headline: string;
  readonly reasons: readonly string[];
}

/** One line per problem, with repeated drift alarms for the same PR folded together. */
export function groupProblems(problems: CrewActivity['problems']): ProblemGroup[] {
  const groups = new Map<string, { kind: string; target: string; reasons: string[] }>();
  problems.forEach((problem, index) => {
    const pr = problem.kind === 'drift_alarm' ? /#\d+/.exec(problem.target)?.[0] : undefined;
    const key = pr ? `drift:${pr}` : String(index);
    const group = groups.get(key) ?? { kind: problem.kind, target: pr ? `PR ${pr}` : problem.target, reasons: [] };
    group.reasons.push(problem.reason);
    groups.set(key, group);
  });
  return [...groups.values()].map((group) => ({
    ...group,
    headline: `${group.reasons.length > 1 ? `${group.reasons.length} alarms, latest: ` : ''}${failureHeadline(group.reasons.at(-1)!)}`,
  }));
}

function formatRecoverySummaryLine(recoveries: MorningReportData['shiftSummary']['recoveries']): string {
  const restarts = recoveries.controllerRestartCount ?? 0;
  if (restarts > 0) {
    const modeLabel = recoveries.proofMode === 'automated_taskkill' ? 'automated controller' : 'controller';
    return `${restarts} ${modeLabel} restart(s); what was interrupted is recorded for ${recoveries.explainedRestartCount ?? 0}.`;
  }
  return `${recoveries.totalCount} recovery event(s) (${recoveries.crashRecoveryCount} crash stale, ${recoveries.requeueCount} requeue).`;
}

export function renderCrewSummaryMarkdown(activity: CrewActivity, attention?: MorningAttention): string {
  const { runId, ended, problems, prs, pauses, jobs, budget } = activity;
  const elapsedMs = activity.endedAtMs === undefined ? undefined : Math.max(0, activity.endedAtMs - activity.startedAtMs);
  const repairLine =
    activity.repairWindow?.durationMs !== null && activity.repairWindow?.durationMs !== undefined
      ? `Repair window: ${formatDurationCompact(activity.repairWindow.durationMs)} (${activity.repairWindow.durationMs} ms; ${activity.repairWindow.startedAt} -> ${activity.repairWindow.endedAt}).`
      : null;
  const recoveryLines =
    activity.recoveries && activity.recoveries.totalCount > 0
      ? [
          '',
          '## Controller restarts & recovery',
          activity.recoveries.summaryLine,
          ...activity.recoveries.events.map((ev) => `- ${ev.timestamp} (${ev.kind}): ${inline(ev.reason)}`),
        ]
      : [];
  return [
    `# Crew run ${runId}`, `ended: ${ended}`,
    ...(attention ? ['', `## ${attention.headline}`, ...(attention.facts ? [`${attention.facts}.`, ''] : []), ...attention.items.map((item) => `- **${item.title}.** ${inline(item.detail)}`)] : []),
    '', '## Problems',
    ...(problems.length ? groupProblems(problems).map((p) => `- ${p.kind} ${p.target}: ${p.headline}`) : ['- None recorded']),
    '', '## Time totals',
    ...(elapsedMs === undefined ? [] : [`Elapsed wall time: ${elapsedMs} ms (${formatDurationCompact(elapsedMs)}).`]),
    ...(repairLine ? [repairLine] : []),
    ...(activity.time ? [timeSummary(activity.time, elapsedMs)] : []),
    ...recoveryLines,
    '', '## Watcher activity',
    ...(activity.watcher ? [watcherSummary(activity.watcher)] : []),
    '', '## Pull requests',
    ...prs.map((pr) => `- PR #${pr.pr} at ${pr.commit}: ${pr.state}, SonarQube ${pr.sonar} — ${inline(pr.reason)}`),
    '', '## Service limits',
    ...pauses.map((p) => `- ${p.service} paused until ${new Date(p.notBefore).toISOString()}: ${inline(p.reason)}`),
    '', '## Crew handoffs',
    ...jobs.flatMap((job) => [`- ${job.jobId}${job.title ? `: ${inline(job.title)}` : ''}`,
      ...job.handoffs.map((h) => `  - ${h.from} → ${h.to}: ${h.kind} — ${h.kind === 'fix_failed' ? failureHeadline(h.why) : `${inline(h.why)}${h.detail && h.detail !== h.why ? `; ${inline(h.detail)}` : ''}`}`)]),
    '', `Budget: $${budget.committedUsd} committed of $${budget.capUsd}; ${budget.unsettled} unsettled reservations.`, '',
  ].join('\n');
}

export function crewReportPaths(stateDir: string) {
  return {
    reportPath: path.join(stateDir, 'crew-report.md'),
    morningHtmlPath: path.join(stateDir, 'reports', 'morning-report.html'),
    morningJsonPath: path.join(stateDir, 'reports', 'morning-report.json'),
  };
}

export async function buildCrewReports(input: ReporterInput): Promise<{
  readonly summaryMarkdown: string;
  readonly morningHtml: string;
  readonly morningJson: string;
  readonly data: MorningReportData;
}> {
  const [crewActivity, morning] = await Promise.all([
    readActivity(input),
    buildMorningReport({
      stateDir: input.stateDir,
      shiftBudgetCapUsd: input.capUsd,
      crewEndedAtMs: input.endedAtMs,
      recordedOnly: true,
      reviewNotes: input.reviewNotes,
    }),
  ]);
  // If the Watcher had not sent its alarm before a kill, the ledger is still authoritative.
  const ledgerProblems = (morning.drift?.needsHuman ?? []).flatMap((row) => {
    const target = `drift:${JSON.stringify([row.prId, row.headCommit, row.causedByUpstreamCommit])}`;
    return crewActivity.problems.some((problem) => problem.target === target) ? [] :
      [{ kind: 'drift_alarm', target: row.prId, reason: row.description }];
  });
  const recoveries = morning.shiftSummary.recoveries;
  const crewRecoveries =
    recoveries.totalCount > 0
      ? {
          totalCount: recoveries.totalCount,
          controllerRestartCount: recoveries.controllerRestartCount ?? 0,
          crashRecoveryCount: recoveries.crashRecoveryCount,
          explainedRestartCount: recoveries.explainedRestartCount ?? 0,
          summaryLine: formatRecoverySummaryLine(recoveries),
          events: recoveries.events,
        }
      : undefined;
  const setupProblems = morning.rejectedAttempts
    .filter((entry) => entry.category === 'setup_blocked')
    .map((entry) => ({ kind: 'setup_blocked', target: entry.runId, reason: entry.rootCause }));
  const combined: CrewActivity = {
    ...crewActivity,
    ...(morning.shiftSummary.repairWindow ? { repairWindow: morning.shiftSummary.repairWindow } : {}),
    ...(crewRecoveries ? { recoveries: crewRecoveries } : {}),
    problems: [...crewActivity.problems, ...setupProblems, ...ledgerProblems],
  };
  const data = sanitizeMorningReportForExport({ ...morning, crewActivity: combined });
  return {
    summaryMarkdown: withoutAnsi(redactSecrets(renderCrewSummaryMarkdown(combined, morning.attention))),
    morningHtml: withoutAnsi(redactSecrets(renderMorningReportHtml(data, { mode: 'static' }))),
    morningJson: `${redactSecrets(JSON.stringify(data, null, 2)).replace(/\\u001b\[[\d;]*m/g, '')}\n`,
    data,
  };
}

export async function writeCrewReports(input: ReporterInput): Promise<void> {
  const built = await buildCrewReports(input);
  const { reportPath, morningHtmlPath, morningJsonPath } = crewReportPaths(input.stateDir);
  writeAtomic(reportPath, built.summaryMarkdown);
  writeAtomic(morningHtmlPath, built.morningHtml);
  writeAtomic(morningJsonPath, built.morningJson);
}

function summarizeBudgetJsonlReadOnly(file: string): {
  readonly totalEvents: number;
  readonly reserveEvents: number;
  readonly settleEvents: number;
  readonly distinctReservations: number;
  readonly committedUsd: number;
  readonly unsettled: readonly Extract<BudgetRow, { t: 'reserve' }>[];
} {
  if (!fs.existsSync(file)) {
    return { totalEvents: 0, reserveEvents: 0, settleEvents: 0, distinctReservations: 0, committedUsd: 0, unsettled: [] };
  }
  const rows: BudgetRow[] = [];
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as BudgetRow;
      if ((row.t === 'reserve' || row.t === 'settle') && typeof row.id === 'string' && Number.isFinite(row.usd)) {
        rows.push(row);
      }
    } catch { /* counted below at the full session cap, as CrewBudget does */ }
  }
  const reserves = new Map<string, Extract<BudgetRow, { t: 'reserve' }>>();
  const settled = new Map<string, number>();
  let reserveEvents = 0;
  let settleEvents = 0;
  for (const row of rows) {
    if (row.t === 'reserve') {
      reserveEvents += 1;
      reserves.set(row.id, row);
    } else {
      settleEvents += 1;
      settled.set(row.id, row.usd);
    }
  }
  let committed = 0;
  const unsettled: Extract<BudgetRow, { t: 'reserve' }>[] = [];
  for (const [id, r] of reserves) {
    const s = settled.get(id);
    if (s !== undefined) {
      committed += s;
    } else {
      committed += r.usd;
      unsettled.push(r);
    }
  }
  const sessionCap = Math.max(0, ...[...reserves.values()].map((r) => r.usd));
  committed += countTornReservations(text) * sessionCap;
  return {
    totalEvents: rows.length,
    reserveEvents,
    settleEvents,
    distinctReservations: reserves.size,
    committedUsd: Number(committed.toFixed(6)),
    unsettled,
  };
}

/**
 * Rebuilds a separate, redacted crew export directory strictly read-only from an existing state directory,
 * leaving the original state directory and any previous exports untouched.
 */
export async function rebuildCrewExport(params: {
  readonly stateDir: string;
  readonly runsDir: string;
  readonly capUsd?: number;
  readonly reviewNotes?: readonly ReviewNote[];
}): Promise<{
  readonly writtenPaths: readonly string[];
  readonly data: MorningReportData;
  readonly recoveryProof: RecoveryProofVerification | null;
}> {
  const stateDir = path.resolve(params.stateDir);
  const runPath = path.join(stateDir, 'crew-run.json');
  if (!fs.existsSync(runPath)) {
    throw new Error(`crew-run.json not found in ${stateDir}`);
  }
  const run = JSON.parse(fs.readFileSync(runPath, 'utf8')) as {
    runId: string;
    startedAtMs: number;
    deadlineMs: number;
    resumeCount: number;
    status: string;
    budgetCapUsd?: number;
  };
  const shiftLogPath = path.join(stateDir, 'runs', `${run.runId}.jsonl`);
  const { events } = readRunLogEvents(shiftLogPath);
  const stopEv = events.findLast((e) => e.role === 'controller' && e.event === 'stopping');
  const endedRaw = stopEv?.detail.trim();
  const ended: StopReason | 'unknown' =
    endedRaw === 'deadline' || endedRaw === 'idle_done' || endedRaw === 'stop_file' || endedRaw === 'step_error' || endedRaw === 'lease_lost'
      ? endedRaw
      : 'unknown';

  let endedAtMs: number | undefined;
  const existingMorningPath = path.join(stateDir, 'reports', 'morning-report.json');
  if (fs.existsSync(existingMorningPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(existingMorningPath, 'utf8')) as {
        crewActivity?: { runId?: string; endedAtMs?: number };
      };
      if (prev.crewActivity?.runId === run.runId && typeof prev.crewActivity.endedAtMs === 'number') {
        endedAtMs = prev.crewActivity.endedAtMs;
      }
    } catch { /* fallback below */ }
  }
  if (endedAtMs === undefined) {
    const timestamps = events.map((e) => Date.parse(e.at)).filter((ms) => Number.isFinite(ms));
    endedAtMs = timestamps.length > 0 ? Math.max(...timestamps) : run.deadlineMs;
  }

  const mailboxFile = path.join(stateDir, 'mailbox.json');
  const mailboxStore = new FileAgentMailboxStore(mailboxFile);
  const sessionId = `crew-${run.runId}`;
  const mailbox = {
    deliveries: () => (fs.existsSync(mailboxFile) ? mailboxStore.listDeliveries({ sessionId }) : Promise.resolve([])),
  };
  const journal = CrewJournal.open(path.join(stateDir, 'journal.json'));
  const budgetInfo = summarizeBudgetJsonlReadOnly(path.join(stateDir, 'budget.jsonl'));
  const budget = {
    committedUsd: () => budgetInfo.committedUsd,
    unsettled: () => [...budgetInfo.unsettled],
  };
  const pauses = new PauseStore(stateDir);
  const waits = new WaitStore(path.join(stateDir, 'sonar-waits.json'));
  const capUsd = params.capUsd ?? run.budgetCapUsd ?? 8;

  const built = await buildCrewReports({
    stateDir,
    runId: run.runId,
    startedAtMs: run.startedAtMs,
    deadlineMs: run.deadlineMs,
    endedAtMs,
    ended,
    capUsd,
    mailbox,
    journal,
    budget,
    pauses,
    waits,
    ...(params.reviewNotes ? { reviewNotes: params.reviewNotes } : {}),
  });

  let recoveryProof: RecoveryProofVerification | null = null;
  let recoveryProofJson: string | null = null;
  let recoveryProofMarkdown: string | null = null;
  const proofPath = path.join(stateDir, 'recovery-proof-report.json');
  if (fs.existsSync(proofPath)) {
    const rawProof = JSON.parse(fs.readFileSync(proofPath, 'utf8')) as RecoveryProofVerification;
    const sourceSnapshots = fs
      .readdirSync(stateDir)
      .filter((name) => /^(pre-kill|post-kill|post-recovery)(-\d+)?-snapshot\.json$/.test(name))
      .sort();
    const stateLabel = path.basename(stateDir).replace(/^\.+/, '') || 'state';
    const reverified = reverifySavedRecoveryProof(rawProof, {
      provenance: {
        rebuiltFrom: stateLabel,
        originalVerifiedAt: rawProof.verifiedAt,
        sourceShiftId: run.runId,
        sourceSnapshots,
        budgetLogSummary: {
          totalEvents: budgetInfo.totalEvents,
          reserveEvents: budgetInfo.reserveEvents,
          settleEvents: budgetInfo.settleEvents,
          distinctReservations: budgetInfo.distinctReservations,
          committedUsd: budgetInfo.committedUsd,
        },
        note: 'Re-verified read-only from persisted shift snapshots and budget.jsonl without modifying the original state directory.',
      },
    });
    recoveryProof = sanitizeRecoveryProofForExport(reverified);
    recoveryProofJson = `${JSON.stringify(recoveryProof, null, 2)}\n`;
    recoveryProofMarkdown = renderRecoveryProofMarkdown(recoveryProof);
  }

  const outDir = path.resolve(params.runsDir);
  fs.mkdirSync(outDir, { recursive: true });
  const tempHtml = path.join(outDir, '.morning-report.html.tmp');
  const tempJson = path.join(outDir, '.morning-report.json.tmp');
  fs.writeFileSync(tempHtml, built.morningHtml, 'utf8');
  fs.writeFileSync(tempJson, built.morningJson, 'utf8');
  try {
    const writtenPaths = exportRunsDir({
      runsDir: outDir,
      shiftLogPath,
      summaryMarkdown: built.summaryMarkdown,
      morningReportHtmlPath: tempHtml,
      morningReportJsonPath: tempJson,
      recoveryProofJson,
      recoveryProofMarkdown,
    });
    return { writtenPaths, data: built.data, recoveryProof };
  } finally {
    fs.rmSync(tempHtml, { force: true });
    fs.rmSync(tempJson, { force: true });
  }
}
