/** Scout: finds work. Reads only; never edits, spends or writes to GitHub. */
import crypto from 'node:crypto';
import type { CrewMessage } from '../messages.js';
import { record, recorded, type Finding, type Outgoing, type RoleContext } from './role.js';

export interface ScoutTools {
  listFindings(signal: AbortSignal): Promise<{ repoBase: string; findings: readonly Finding[] }>;
  /** The open PR already covering this finding, whoever opened it, or null. */
  openPrFor(finding: Finding): Promise<{ pr: number } | null>;
}

export const jobIdFor = (finding: Finding): string =>
  `job-${crypto.createHash('sha256').update([finding.lane, finding.findingId].join('|')).digest('hex').slice(0, 16)}`;

export async function handle(
  message: CrewMessage,
  context: RoleContext & { readonly tools: ScoutTools; readonly maxJobs: number; readonly note: (jobId: string, text: string) => void },
): Promise<Outgoing[]> {
  if (message.kind !== 'tick') return [];
  const { repoBase, findings } = await context.tools.listFindings(context.signal);
  const out: Outgoing[] = [];
  for (const finding of findings) {
    if (out.length >= context.maxJobs) break;
    const jobId = jobIdFor(finding);
    if (await recorded(context, jobId, 'published')) continue;
    const open = await context.tools.openPrFor(finding);
    if (open) {
      context.note(jobId, `open PR #${open.pr} already covers ${finding.findingId}; nothing spent`);
      continue;
    }
    if (!(await recorded(context, jobId, 'job'))) await record(context, jobId, 'job', { finding, repoBase });
    out.push({
      to: 'fixer',
      message: { kind: 'fix_job', jobId, attempt: 1, finding: { ...finding }, repoBase, budgetUsd: context.budget.capFor(1) },
      why: `${finding.provenance} ${finding.ruleId} in ${finding.file}`,
    });
  }
  return out;
}
