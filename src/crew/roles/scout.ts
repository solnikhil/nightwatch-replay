/** Scout: finds work. Reads only; never edits, spends or writes to GitHub. */
import crypto from 'node:crypto';
import type { CrewMessage } from '../messages.js';
import { record, recorded, type Finding, type JobRecord, type Outgoing, type RoleContext } from './role.js';

export interface ScoutTools {
  listFindings(signal: AbortSignal): Promise<{ repoBase: string; findings: readonly Finding[] }>;
  /** The open PR already covering this finding, whoever opened it, or null. */
  openPrFor(finding: Finding): Promise<{ pr: number } | null>;
}

export const jobIdFor = (finding: Finding): string =>
  `job-${crypto.createHash('sha256').update([finding.lane, finding.findingId].join('|')).digest('hex').slice(0, 16)}`;

type ScoutContext = RoleContext & {
  readonly tools: ScoutTools;
  readonly runId: string;
  readonly maxJobs: number;
  readonly note: (jobId: string, text: string) => void;
};

async function select(context: ScoutContext): Promise<JobRecord[]> {
  const jobs = (await context.journal.records()).filter((row) => row.stepId === 'job' && row.status === 'succeeded');
  const admitted = await Promise.all(jobs.map(({ jobId }) => recorded<{ runId?: string }>(context, jobId, 'job')));
  const slots = context.maxJobs - admitted.filter((job) => job?.runId === context.runId).length;
  if (slots <= 0) return [];
  const { repoBase, findings } = await context.tools.listFindings(context.signal);
  const seen = new Set(jobs.map(({ jobId }) => jobId));
  const batch: JobRecord[] = [];
  for (const finding of findings) {
    if (batch.length >= slots) break;
    const jobId = jobIdFor(finding);
    if (seen.has(jobId) || await recorded(context, jobId, 'published')) continue;
    const open = await context.tools.openPrFor(finding);
    if (open) {
      context.note(jobId, `open PR #${open.pr} already covers ${finding.findingId}; nothing spent`);
      continue;
    }
    seen.add(jobId);
    batch.push({ finding, repoBase });
  }
  return batch;
}

export async function handle(
  message: CrewMessage,
  context: ScoutContext,
): Promise<Outgoing[]> {
  if (message.kind !== 'tick') return [];
  // Replay this tick's exact handoffs if killed between recording admissions and sending them.
  const tick = `scout-batch:${context.runId}`;
  let batch = await recorded<JobRecord[]>(context, message.jobId, tick);
  if (!batch) {
    batch = await select(context);
    await record(context, message.jobId, tick, batch);
  }
  const out: Outgoing[] = [];
  for (const { finding, repoBase } of batch) {
    const jobId = jobIdFor(finding);
    await record(context, jobId, 'job', { finding, repoBase, runId: context.runId });
    out.push({
      to: 'fixer',
      message: { kind: 'fix_job', jobId, attempt: 1, finding: { ...finding }, repoBase, budgetUsd: context.budget.capFor(1) },
      why: `${finding.provenance} ${finding.ruleId} in ${finding.file}`,
    });
  }
  return out;
}
