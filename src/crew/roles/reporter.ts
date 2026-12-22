/** Reporter projects recorded state into artifacts. It does not run checks or use any role's tools. */
import path from 'node:path';
import type { AgentMailboxDelivery } from '@future-agi/omega-core';
import { redactSecrets } from '../../isolation.js';
import { buildMorningReport, sanitizeMorningReportForExport } from '../../morning-report.js';
import { renderMorningReportHtml } from '../../morning-report-html.js';
import type { TimeAccounting } from '../../watch-shift.js';
import { readCrewRuntime, timeSummary, watcherSummary, type WatcherActivity } from '../report-runtime.js';
import { writeAtomic } from '../atomic.js';
import type { CrewBudget } from '../budget.js';
import type { StopReason } from '../controller.js';
import { describeRun } from '../honest.js';
import type { CrewJournal } from '../journal.js';
import type { Pause, PauseStore } from '../limits.js';
import type { CrewMailbox } from '../mailbox.js';
import { MessageError, validateMessage, type CrewMessage } from '../messages.js';
import { isPrOutcome, reportPrs, type CrewPrActivity, type PublishedPr } from '../report-prs.js';
import { SonarGateStore } from '../sonar-gates.js';
import type { TerminalDecision, WaitStore } from './publisher.js';
import type { JobRecord } from './role.js';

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
  readonly ended: StopReason;
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  readonly endedAtMs?: number;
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
  readonly ended: StopReason;
  readonly capUsd: number;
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
    if (!terminal || activeWaits.has(jobId)) {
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

const inline = (text: string) => text.replace(/\s+/g, ' ').trim();

function summary(activity: CrewActivity): string {
  const { runId, ended, problems, prs, pauses, jobs, budget } = activity;
  return [
    `# Crew run ${runId}`, `ended: ${ended}`, '', '## Problems',
    ...(problems.length ? problems.map((p) => `- ${p.kind} ${p.target}: ${inline(p.reason)}`) : ['- None recorded']),
    '', '## Time totals',
    ...(activity.endedAtMs === undefined ? [] : [`Elapsed wall time: ${Math.max(0, activity.endedAtMs - activity.startedAtMs)} ms.`]),
    ...(activity.time ? [timeSummary(activity.time)] : []),
    '', '## Watcher activity',
    ...(activity.watcher ? [watcherSummary(activity.watcher)] : []),
    '', '## Pull requests',
    ...prs.map((pr) => `- PR #${pr.pr} at ${pr.commit}: ${pr.state}, SonarQube ${pr.sonar} — ${inline(pr.reason)}`),
    '', '## Service limits',
    ...pauses.map((p) => `- ${p.service} paused until ${new Date(p.notBefore).toISOString()}: ${inline(p.reason)}`),
    '', '## Crew handoffs',
    ...jobs.flatMap((job) => [`- ${job.jobId}${job.title ? `: ${inline(job.title)}` : ''}`,
      ...job.handoffs.map((h) => `  - ${h.from} → ${h.to}: ${h.kind} — ${inline(h.why)}${h.detail && h.detail !== h.why ? `; ${inline(h.detail)}` : ''}`)]),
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

export async function writeCrewReports(input: ReporterInput): Promise<void> {
  const [crewActivity, morning] = await Promise.all([
    readActivity(input),
    buildMorningReport({ stateDir: input.stateDir, shiftBudgetCapUsd: input.capUsd, recordedOnly: true }),
  ]);
  // If the Watcher had not sent its alarm before a kill, the ledger is still authoritative.
  const ledgerProblems = (morning.drift?.needsHuman ?? []).flatMap((row) => {
    const target = `drift:${JSON.stringify([row.prId, row.headCommit, row.causedByUpstreamCommit])}`;
    return crewActivity.problems.some((problem) => problem.target === target) ? [] :
      [{ kind: 'drift_alarm', target: row.prId, reason: row.description }];
  });
  const combined = { ...crewActivity, problems: [...crewActivity.problems, ...ledgerProblems] };
  const data = sanitizeMorningReportForExport({ ...morning, crewActivity: combined });
  const { reportPath, morningHtmlPath, morningJsonPath } = crewReportPaths(input.stateDir);
  writeAtomic(reportPath, redactSecrets(summary(combined)));
  writeAtomic(morningHtmlPath, redactSecrets(renderMorningReportHtml(data, { mode: 'static' })));
  writeAtomic(morningJsonPath, `${redactSecrets(JSON.stringify(data, null, 2))}\n`);
}
