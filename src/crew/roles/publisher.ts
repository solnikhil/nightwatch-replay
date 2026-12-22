/**
 * Publisher: opens the draft PR, then waits for SonarQube as stored state (never a sleep), so other PRs move on.
 * It only edits PRs carrying the crew's marker, and marks one ready only on a passing gate for that exact commit
 * with public tests that really passed.
 */
import fs from 'node:fs';
import { classifySonarWait, describeRun } from '../honest.js';
import type { CrewMessage } from '../messages.js';
import { jobRecord, record, recorded, type JobRecord, type Outgoing, type RoleContext, type VerifiedMessage } from './role.js';

export type GateResult = Parameters<typeof classifySonarWait>[0];

export interface PublisherTools {
  /** Local mode: `publish` only records the candidate (`pr` 0); there is no PR, gate or GitHub write. */
  readonly localOnly?: boolean;
  /** The open PR for this job's branch, or null. */
  findPr(jobId: string, job: JobRecord): Promise<{ pr: number; body: string; headCommit: string } | null>;
  /** Pushes the commit and creates the draft PR, or reuses the one on the branch. Safe to repeat. */
  publish(input: { jobId: string; job: JobRecord; commit: string; title: string; body: string }): Promise<{ pr: number }>;
  updateBody(pr: number, body: string): Promise<void>;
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

export const crewMarker = (jobId: string): string => `<!-- nightwatch-crew job:${jobId} -->`;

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
    `- ${publicLine}`,
    `- ${describeRun('additive tests', message.additiveTests)}`,
    `- SonarQube: ${sonar}`,
    `- commit: ${message.commit}`,
    '',
    crewMarker(message.jobId),
  ].join('\n');
}

type Context = RoleContext & { readonly tools: PublisherTools; readonly waits: WaitStore };

const blocked = (message: VerifiedMessage, pr: number, reason: string): Outgoing[] => [
  {
    to: 'reporter',
    message: { kind: 'pr_blocked', jobId: message.jobId, attempt: message.attempt, commit: message.commit, pr, reason },
    why: reason,
  },
];

/** Opens the PR and starts the stored wait. The outcome comes later from `poll`. */
export async function handle(message: CrewMessage, context: Context): Promise<Outgoing[]> {
  if (message.kind !== 'verified') return [];
  const { jobId, commit } = message;
  if (context.waits.all()[jobId] || (await recorded(context, jobId, 'outcome'))) return [];
  const job = await jobRecord(context, jobId);
  const held = message.evidence['publishBlocked'];
  if (context.tools.localOnly || held) {
    const reason = held ? `publishing blocked: ${String(held)}` : 'local mode: candidate kept here, nothing sent to GitHub';
    if (!held) {
      await context.tools.publish({ jobId, job, commit, title: job.finding.title, body: prBody(job, message, 'not analysed (local)') });
    }
    await record(context, jobId, 'published', { pr: 0, commit });
    await record(context, jobId, 'outcome', { pr: 0, commit, reason });
    return blocked(message, 0, reason);
  }
  const open = await context.tools.findPr(jobId, job);
  if (open && !open.body.includes(crewMarker(jobId))) {
    return blocked(message, open.pr, 'an open PR on this branch was not opened by the crew; left untouched');
  }
  const { pr } =
    open && open.headCommit === commit
      ? open
      : await context.tools.publish({ jobId, job, commit, title: job.finding.title, body: prBody(job, message, 'not yet analysed') });
  context.signal.throwIfAborted();
  await record(context, jobId, 'published', { pr, commit });
  const now = context.now();
  context.waits.set(jobId, { pr, message, firstPollAt: now, nextPollAt: now, polls: 0 });
  return [];
}

/** One gate check for one due wait. */
export async function poll(
  wait: PrWait,
  context: Context & { readonly policy: SonarWaitPolicy; readonly allowPromoteReady?: boolean; readonly rechecks?: WaitStore },
): Promise<Outgoing[]> {
  const { message, pr, firstPollAt } = wait;
  const { jobId, commit, attempt } = message;
  const result = await context.tools.gate(pr, commit, context.signal);
  context.signal.throwIfAborted();
  const polls = wait.polls + 1;
  const now = context.now();
  const ended = polls >= context.policy.maxPolls || now - firstPollAt >= context.policy.limitMs;
  const sonar = classifySonarWait(result, ended);
  if (sonar === 'pending' && !ended) {
    context.waits.set(jobId, { ...wait, polls, nextPollAt: now + context.policy.intervalMs });
    return [];
  }
  const job = await jobRecord(context, jobId);
  await context.tools.updateBody(pr, prBody(job, message, sonar));
  const testsPassed = message.publicTests.outcome === 'pass';
  let out: Outgoing[];
  if (sonar === 'passed' && testsPassed) {
    const draft = context.allowPromoteReady !== true;
    if (!draft) await context.tools.markReady(pr, commit);
    out = [
      {
        to: 'watcher',
        message: { kind: 'pr_ready', jobId, attempt, commit, pr, ...(draft ? { draft } : {}) },
        why: draft ? 'ready for review, left as draft' : 'SonarQube gate passed and public tests passed',
      },
    ];
  } else {
    const reason =
      sonar === 'passed'
        ? `public tests ${message.publicTests.outcome}; left as draft`
        : sonar === 'pending'
          ? 'sonar_still_pending_after_limit'
          : `sonar_${sonar}`;
    out = blocked(message, pr, reason);
  }
  await record(context, jobId, 'outcome', { pr, commit, sonar });
  if (sonar === 'pending' || sonar === 'never_analysed') context.rechecks?.set(jobId, wait);
  context.waits.set(jobId, undefined);
  return out;
}
