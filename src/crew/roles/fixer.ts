/**
 * Fixer: makes one local commit for a job under a spend cap. It never verifies, pushes or opens a PR.
 * A commit that already exists is handed on without a new session; a session killed before committing stays
 * charged in full and gets one more run.
 */
import { ServiceLimitError } from '../limits.js';
import type { CrewMessage } from '../messages.js';
import { jobRecord, record, recorded, type JobRecord, type Outgoing, type RoleContext } from './role.js';

/** Paid sessions per (job, attempt): the first one and one rerun after a crash. */
const MAX_SESSIONS = 2;

export interface FixInput extends JobRecord {
  readonly jobId: string;
  readonly attempt: number;
  readonly capUsd: number;
  /** Why the Verifier rejected the previous attempt. */
  readonly rejection?: string;
  readonly signal: AbortSignal;
}

export interface Commit {
  readonly commit: string;
  readonly worktree: string;
}

export interface FixerTools {
  /** The commit this job and attempt already produced, if any. */
  findCommit(jobId: string, attempt: number): Promise<Commit | null>;
  repair(input: FixInput): Promise<(Commit | { readonly failed: string }) & { readonly spendUsd: number }>;
}

export async function handle(message: CrewMessage, context: RoleContext & { readonly tools: FixerTools }): Promise<Outgoing[]> {
  if (message.kind !== 'fix_job' && message.kind !== 'retry_job') return [];
  const { jobId, attempt } = message;
  const failed = (reason: string): Outgoing[] => [
    { to: 'reporter', message: { kind: 'fix_failed', jobId, attempt, reason }, why: reason },
  ];
  const candidate = (done: Commit & { spendUsd: number }, why: string): Outgoing[] => [
    { to: 'verifier', message: { kind: 'candidate', jobId, attempt, ...done }, why },
  ];

  const step = `fix-a${attempt}`;
  const earlier = await recorded<(Commit & { spendUsd: number }) | { failed: string }>(context, jobId, step);
  if (earlier) return 'failed' in earlier ? failed(earlier.failed) : candidate(earlier, 'recorded commit, no new session');

  const found = await context.tools.findCommit(jobId, attempt);
  if (found) {
    const done = { commit: found.commit, worktree: found.worktree, spendUsd: 0 };
    await record(context, jobId, step, done);
    return candidate(done, 'commit found from an interrupted run, no new session');
  }

  const sessions = context.budget.sessions(jobId, attempt);
  if (sessions >= MAX_SESSIONS) return failed(`${sessions} sessions ended without a result; not spending again`);
  const job = await jobRecord(context, jobId);
  context.signal.throwIfAborted();
  const reserved = context.budget.reserve(jobId, attempt);
  if (!reserved.ok) return failed(`no budget: ${reserved.reason}`);

  let result: Awaited<ReturnType<FixerTools['repair']>>;
  try {
    result = await context.tools.repair({
      ...job,
      jobId,
      attempt,
      capUsd: reserved.usd,
      ...(message.kind === 'retry_job' ? { rejection: message.reason } : {}),
      signal: context.signal,
    });
  } catch (error) {
    context.signal.throwIfAborted();
    if (error instanceof ServiceLimitError) context.budget.settle(reserved.id, error.spendUsd, true);
    throw error;
  }
  // A stopped session has no trustworthy cost, so it keeps its full reservation.
  context.signal.throwIfAborted();
  context.budget.settle(reserved.id, result.spendUsd);
  if ('failed' in result) {
    await record(context, jobId, step, { failed: result.failed });
    return failed(result.failed);
  }
  const done = { commit: result.commit, worktree: result.worktree, spendUsd: result.spendUsd };
  await record(context, jobId, step, done);
  return candidate(done, `attempt ${attempt} committed`);
}
