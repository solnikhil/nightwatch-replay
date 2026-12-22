/**
 * Publisher: opens the draft PR, then waits for SonarQube as stored state (never a sleep), so other PRs move on.
 * It only edits PRs carrying the crew's marker, and marks one ready only on a passing gate for that exact commit
 * with public tests that really passed.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { classifySonarWait, describeRun, type SonarWaitOutcome } from '../honest.js';
import type { CrewMessage, TestRun } from '../messages.js';
import { jobRecord, record, recorded, type JobRecord, type Outgoing, type RoleContext, type VerifiedMessage } from './role.js';

export type GateResult = Parameters<typeof classifySonarWait>[0] & { readonly evaluationSequence?: number };

export interface PublisherTools {
  /** Local mode: `publish` only records the candidate (`pr` 0); there is no PR, gate or GitHub write. */
  readonly localOnly?: boolean;
  readonly projectName?: string;
  /** The open PR for this job's branch, or null. */
  findPr(jobId: string, job: JobRecord): Promise<{ pr: number; body: string; headCommit: string } | null>;
  /** Records the reused PR as a candidate: a run killed after creating it may not have. Safe to repeat. */
  recordReused(input: { jobId: string; job: JobRecord; commit: string; title: string; body: string }): Promise<void>;
  /** Pushes the commit and creates the draft PR, or reuses the one on the branch. Safe to repeat. */
  publish(input: { jobId: string; job: JobRecord; commit: string; title: string; body: string }): Promise<{ pr: number }>;
  updateBody(pr: number, body: string, commit?: string): Promise<void>;
  markReady(pr: number, commit: string): Promise<void>;
  gate(pr: number, commit: string, signal: AbortSignal): Promise<GateResult>;
}

export interface SonarWaitPolicy {
  readonly maxPolls: number;
  readonly limitMs: number;
  readonly intervalMs: number;
}
export const DEFAULT_SONAR_WAIT: SonarWaitPolicy = { maxPolls: 3, limitMs: 15 * 60_000, intervalMs: 5 * 60_000 };

export interface PrWait {
  /** Older stored waits did not carry an ID. */
  readonly waitId?: string;
  readonly pr: number;
  readonly message: VerifiedMessage;
  readonly firstPollAt: number;
  readonly nextPollAt: number;
  readonly polls: number;
}

/** Open waits, one per job, rewritten atomically so a restart keeps the original time limit. */
export class WaitStore {
  constructor(readonly file: string) {}

  all(): Record<string, PrWait> {
    if (!fs.existsSync(this.file)) return {};
    return JSON.parse(fs.readFileSync(this.file, 'utf8')) as Record<string, PrWait>;
  }

  set(jobId: string, wait: PrWait | undefined): void {
    const next = { ...this.all() };
    if (wait) next[jobId] = wait;
    else delete next[jobId];
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(next));
    fs.renameSync(`${this.file}.tmp`, this.file);
  }

  due(now: number): PrWait | undefined {
    return Object.values(this.all())
      .filter((w) => w.nextPollAt <= now)
      .sort((a, b) => a.nextPollAt - b.nextPollAt)[0];
  }
}

const initialWaitId = (pr: number, commit: string): string => `initial-${pr}-${commit}`;
const waitIdentity = (wait: PrWait): string => wait.waitId ?? initialWaitId(wait.pr, wait.message.commit);
const recheckIdentity = (wait: PrWait): string => wait.waitId ?? `recheck-${waitIdentity(wait)}-${wait.firstPollAt}`;
const outcomeStep = (waitId: string): string => `outcome:${waitId}`;

/** Move scheduled rechecks without overwriting an active wait or reviving a transfer already made. */
export function activateRechecks(waits: WaitStore, rechecks: WaitStore, now: number): PrWait[] {
  const active = waits.all();
  const started: PrWait[] = [];
  for (const [jobId, wait] of Object.entries(rechecks.all())) {
    const waitId = recheckIdentity(wait);
    const existing = active[jobId];
    if (existing && waitIdentity(existing) !== waitId) continue;
    if (!existing) {
      const next = { ...wait, waitId, polls: 0, firstPollAt: now, nextPollAt: now };
      waits.set(jobId, next);
      started.push(next);
    }
    // A kill after writing the active wait leaves both files pointing at this same wait ID.
    rechecks.set(jobId, undefined);
  }
  return started;
}

export const crewMarker = (jobId: string): string => `<!-- nightwatch-crew job:${jobId} -->`;

export function prTitle(project: string, { file, title, ruleId }: JobRecord['finding']): string {
  const name = file ? path.posix.basename(file.replaceAll('\\', '/')) : 'unknown';
  return `[Nightwatch] fix(${project}/${name}): ${title.replace(/\s+/g, ' ').trim()} (${ruleId})`;
}

export function prBody(job: JobRecord, message: VerifiedMessage, sonar: string): string {
  const files = (message.evidence['publicTestFiles'] as string[] | undefined) ?? [];
  const { outcome } = message.publicTests;
  const publicLine =
    outcome === 'pass' && files.length > 0
      ? `public tests pass: ${files.join(', ')}`
      : describeRun('public tests', outcome === 'pass' ? { outcome: 'not_run', reason: 'no test file names recorded' } : message.publicTests);
  return [
    `${job.finding.title} (${job.finding.ruleId}, ${job.finding.file})`,
    '',
    `- evidence: ${String(message.evidence['evidenceKind'] ?? job.finding.evidenceKind)} (from ${String(message.evidence['provenance'] ?? job.finding.provenance)})`,
    ...(typeof message.evidence['staticMethod'] === 'string' ? [
      `- method: ${message.evidence['staticMethod']} (not a behavioral replay)`,
      `- type resolution: ${String(message.evidence['typeResolution'] ?? 'not recorded')}`,
      `- TypeScript comparison: ${String((message.evidence['typeScriptCheck'] as TestRun | undefined)?.outcome ?? 'not recorded')}`,
    ] : []),
    ...(typeof message.evidence['rejectionBehavior'] === 'string' ? [`- ${message.evidence['rejectionBehavior']}`] : []),
    ...(typeof message.evidence['timingReview'] === 'string' ? [`- ${message.evidence['timingReview']}`] : []),
    `- ${publicLine}`,
    `- ${describeRun('additive tests', message.additiveTests)}`,
    `- SonarQube: ${sonar}`,
    `- commit: ${message.commit}`,
    '',
    crewMarker(message.jobId),
  ].join('\n');
}

type Context = RoleContext & { readonly tools: PublisherTools; readonly waits: WaitStore };

const blocked = (message: VerifiedMessage, pr: number, reason: string, outcomeId?: string): Outgoing[] => [
  {
    to: 'reporter',
    message: { kind: 'pr_blocked', jobId: message.jobId, attempt: message.attempt, commit: message.commit, pr, reason,
      ...(outcomeId ? { outcomeId } : {}),
    },
    why: reason,
  },
];

/** Opens the PR and starts the stored wait. The outcome comes later from `poll`. */
export async function handle(message: CrewMessage, context: Context): Promise<Outgoing[]> {
  if (message.kind !== 'verified') return [];
  const { jobId, commit } = message;
  if (context.waits.all()[jobId] || (await recorded(context, jobId, 'outcome'))) return [];
  const published = await recorded<{ pr: number }>(context, jobId, 'published');
  if (published && (await recorded(context, jobId, outcomeStep(initialWaitId(published.pr, commit))))) return [];
  const job = await jobRecord(context, jobId);
  const title = prTitle(context.tools.projectName ?? 'Nightwatch', job.finding);
  const held = message.evidence['publishBlocked'];
  if (context.tools.localOnly || held) {
    const reason = held ? `publishing blocked: ${String(held)}` : 'local mode: candidate kept here, nothing sent to GitHub';
    if (!held) {
      await context.tools.publish({ jobId, job, commit, title, body: prBody(job, message, 'not analysed (local)') });
    }
    await record(context, jobId, 'published', { pr: 0, commit });
    await record(context, jobId, 'outcome', { pr: 0, commit, reason });
    return blocked(message, 0, reason);
  }
  const open = await context.tools.findPr(jobId, job);
  context.signal.throwIfAborted();
  if (open && !open.body.includes(crewMarker(jobId))) {
    return blocked(message, open.pr, 'an open PR on this branch was not opened by the crew; left untouched');
  }
  const reused = open?.headCommit === commit ? open : undefined;
  if (reused) await context.tools.recordReused({ jobId, job, commit, title, body: reused.body });
  context.signal.throwIfAborted();
  const { pr } =
    reused ?? (await context.tools.publish({ jobId, job, commit, title, body: prBody(job, message, 'not_checked (first poll pending)') }));
  context.signal.throwIfAborted();
  await record(context, jobId, 'published', { pr, commit });
  const now = context.now();
  context.waits.set(jobId, { waitId: initialWaitId(pr, commit), pr, message, firstPollAt: now, nextPollAt: now, polls: 0 });
  return [];
}

type PollContext = Context & {
  readonly policy: SonarWaitPolicy;
  readonly allowPromoteReady?: boolean;
  readonly rechecks?: WaitStore;
  /** Must deliver idempotently. The wait remains open until this succeeds. */
  readonly send: (out: readonly Outgoing[]) => Promise<void>;
};

export interface TerminalDecision {
  readonly pr: number;
  readonly commit: string;
  readonly sonar: SonarWaitOutcome;
  readonly sonarReason?: string;
  /** The corresponding immutable SonarGateStore evaluation (real tools). */
  readonly gateSequence?: number;
}

interface PollOutcome extends TerminalDecision {
  readonly out: readonly Outgoing[];
  readonly recheckId?: string;
}

async function pollDecision(wait: PrWait, waitId: string, context: PollContext): Promise<TerminalDecision | string> {
  const { pr, firstPollAt, message: { jobId, commit } } = wait;
  const stepId = `sonar-decision:${waitId}`;
  const previous = await recorded<TerminalDecision>(context, jobId, stepId);
  if (previous) return previous;
  const result = await context.tools.gate(pr, commit, context.signal);
  context.signal.throwIfAborted();
  const polls = wait.polls + 1;
  const now = context.now();
  const ended = polls >= context.policy.maxPolls || now - firstPollAt >= context.policy.limitMs;
  const sonar = classifySonarWait(result, ended);
  if ((sonar === 'pending' || sonar === 'not_checked') && !ended) {
    context.waits.set(jobId, { ...wait, polls, nextPollAt: now + context.policy.intervalMs });
    if (sonar === 'pending') return 'SonarQube analysis pending; poll rescheduled';
    return `SonarQube not_checked${result.reason ? `: ${result.reason}` : ''}; poll rescheduled`;
  }
  // Save the verdict before editing GitHub. A restart resumes the decision instead of asking Sonar again.
  const decision = { pr, commit, sonar, sonarReason: result.reason, gateSequence: result.evaluationSequence };
  await record(context, jobId, stepId, decision);
  return decision;
}

async function applyDecision(wait: PrWait, decision: TerminalDecision, waitId: string, context: PollContext): Promise<PollOutcome> {
  const { message } = wait;
  const { pr, commit, sonar } = decision;
  const { jobId, attempt } = message;
  const job = await jobRecord(context, jobId);
  context.signal.throwIfAborted();
  const gateSummary = sonar === 'not_checked' && decision.sonarReason ? `${sonar}: ${decision.sonarReason}` : sonar;
  await context.tools.updateBody(pr, prBody(job, message, gateSummary), commit);
  context.signal.throwIfAborted();
  if (sonar === 'passed' && message.publicTests.outcome === 'pass') {
    const draft = context.allowPromoteReady !== true;
    if (!draft) await context.tools.markReady(pr, commit);
    return { ...decision, out: [{
      to: 'watcher',
      message: { kind: 'pr_ready', jobId, attempt, commit, pr, outcomeId: waitId, ...(draft ? { draft } : {}) },
      why: draft ? 'ready for review, left as draft' : 'SonarQube gate passed and public tests passed',
    }] };
  }
  const reason = sonar === 'passed'
    ? `public tests ${message.publicTests.outcome}; left as draft`
    : sonar === 'pending' ? 'sonar_still_pending_after_limit' : `sonar_${gateSummary}`;
  const out = blocked(message, pr, reason, waitId);
  const recheckId = sonar === 'pending' || sonar === 'never_analysed' || sonar === 'not_checked' ? randomUUID() : undefined;
  return { ...decision, out, ...(recheckId ? { recheckId } : {}) };
}

/** Check one due wait, or resume a terminal outcome until its handoff has been delivered. */
export async function poll(wait: PrWait, context: PollContext): Promise<string> {
  const { jobId } = wait.message;
  const waitId = waitIdentity(wait);
  const stepId = outcomeStep(waitId);
  let outcome = await recorded<PollOutcome>(context, jobId, stepId);
  if (!outcome) {
    const decision = await pollDecision(wait, waitId, context);
    if (typeof decision === 'string') return decision;
    context.signal.throwIfAborted();
    outcome = await applyDecision(wait, decision, waitId, context);
    await record(context, jobId, stepId, outcome);
  }
  context.signal.throwIfAborted();
  await context.send(outcome.out);
  context.signal.throwIfAborted();
  const rechecks = context.rechecks;
  if (outcome.recheckId) rechecks?.set(jobId, { ...wait, waitId: outcome.recheckId });
  else if (rechecks) {
    const queued = rechecks.all()[jobId];
    if (queued && recheckIdentity(queued) === waitId) rechecks.set(jobId, undefined);
  }
  context.waits.set(jobId, undefined);
  return `SonarQube ${outcome.sonar}; ${outcome.out.map(({ why }) => why).join('; ')}`;
}
