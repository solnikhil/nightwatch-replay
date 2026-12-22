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

export interface FixCheckInput extends JobRecord {
  readonly jobId: string;
  readonly attempt: number;
  /** Why the Verifier rejected the previous attempt. */
  readonly rejection?: string;
  readonly signal: AbortSignal;
}

export interface FixInput extends FixCheckInput {
  readonly capUsd: number;
}

export type FixCheck = { readonly failed: string } | { readonly notReproduced: string };
export const NO_REPRODUCTION = 'not reproduced on the current code';

export interface Commit {
  readonly commit: string;
  readonly worktree: string;
}

export interface FixerTools {
  /** The commit this job and attempt already produced, if any. */
  findCommit(jobId: string, attempt: number): Promise<Commit | null>;
  /** Free gate; no paid authoring or repair calls are allowed here. */
  precheck?(input: FixCheckInput): Promise<FixCheck | undefined>;
  repair(input: FixInput): Promise<(Commit | FixCheck) & { readonly spendUsd: number }>;
}

export async function handle(message: CrewMessage, context: RoleContext & { readonly tools: FixerTools; readonly replayOnly?: boolean }): Promise<Outgoing[]> {
  if (message.kind !== 'fix_job' && message.kind !== 'retry_job') return [];
  const { jobId, attempt } = message;
  const failed = (reason: string): Outgoing[] => [
    { to: 'reporter', message: { kind: 'fix_failed', jobId, attempt, reason }, why: reason },
  ];
  const noReproduction = (detail: string, priorSpend: boolean): Outgoing[] => {
    const reason = `${NO_REPRODUCTION}, ${priorSpend ? 'no further session' : 'nothing spent'} (${detail})`;
    return [{ to: 'reporter', message: { kind: 'not_reproduced', jobId, attempt, reason }, why: reason }];
  };
  const candidate = (done: Commit & { spendUsd: number }, why: string): Outgoing[] => [
    { to: 'verifier', message: { kind: 'candidate', jobId, attempt, ...done }, why },
  ];

  const step = `fix-a${attempt}`;
  const rows = context.budget.rows();
  const spentBefore = rows.some((r) => r.t === 'reserve' && r.jobId === jobId &&
    (rows.find((s) => s.t === 'settle' && s.id === r.id)?.usd ?? r.usd) > 0);
  if (message.kind === 'retry_job' && /not_reproduced_on_base\b/.test(message.reason)) {
    return noReproduction('prior verification found no defect on base', spentBefore);
  }
  const earlier = await recorded<(Commit & { spendUsd: number }) | (FixCheck & { spendUsd?: number; priorSpend?: boolean })>(context, jobId, step);
  if (earlier) {
    if ('notReproduced' in earlier) return noReproduction(earlier.notReproduced, earlier.priorSpend === true || (earlier.spendUsd ?? 0) > 0);
    return 'failed' in earlier ? failed(earlier.failed) : candidate(earlier, 'recorded commit, no new session');
  }

  const found = await context.tools.findCommit(jobId, attempt);
  if (found) {
    const done = { commit: found.commit, worktree: found.worktree, spendUsd: 0 };
    await record(context, jobId, step, done);
    return candidate(done, 'commit found from an interrupted run, no new session');
  }

  if (context.replayOnly) throw new Error('interrupted Fixer result disappeared before replay; no new session started');
  const sessions = context.budget.sessions(jobId, attempt);
  if (sessions >= MAX_SESSIONS) return failed(`${sessions} sessions ended without a result; not spending again`);
  const job = await jobRecord(context, jobId);
  const input = { ...job, jobId, attempt, signal: context.signal,
    ...(message.kind === 'retry_job' ? { rejection: message.reason } : {}) };
  const precheck = await context.tools.precheck?.(input);
  context.signal.throwIfAborted();
  if (precheck) {
    await record(context, jobId, step, { ...precheck, priorSpend: spentBefore });
    return 'failed' in precheck ? failed(precheck.failed) : noReproduction(precheck.notReproduced, spentBefore);
  }
  const reserved = context.budget.reserve(jobId, attempt);
  if (!reserved.ok) return failed(`no budget: ${reserved.reason}`);

  let result: Awaited<ReturnType<FixerTools['repair']>>;
  try {
    result = await context.tools.repair({ ...input, capUsd: reserved.usd });
  } catch (error) {
    context.signal.throwIfAborted();
    if (error instanceof ServiceLimitError) context.budget.settle(reserved.id, error.spendUsd, true);
    throw error;
  }
  // A stopped session has no trustworthy cost, so it keeps its full reservation.
  context.signal.throwIfAborted();
  context.budget.settle(reserved.id, result.spendUsd);
  if ('notReproduced' in result) {
    await record(context, jobId, step, result);
    return noReproduction(result.notReproduced, spentBefore || result.spendUsd > 0);
  }
  if ('failed' in result) {
    await record(context, jobId, step, { failed: result.failed });
    return failed(result.failed);
  }
  const done = { commit: result.commit, worktree: result.worktree, spendUsd: result.spendUsd };
  await record(context, jobId, step, done);
  return candidate(done, `attempt ${attempt} committed`);
}
