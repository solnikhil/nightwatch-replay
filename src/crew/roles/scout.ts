/** Scout: finds work. Reads only; never edits, spends or writes to GitHub. */
import crypto from 'node:crypto';
import type { FlakyDetectionResult } from '../../types.js';
import type { CrewMessage } from '../messages.js';
import { record, recorded, type Finding, type JobRecord, type Outgoing, type RoleContext } from './role.js';

export interface ScoutTools {
  listFindings(signal: AbortSignal): Promise<{ repoBase: string; findings: readonly Finding[] }>;
  diagnoseFlaky?(detection: FlakyDetectionResult, runId: string, signal: AbortSignal): Promise<FlakyDiagnosis>;
  /** Load one snapshot, then match any number of findings locally. */
  openPrLookup(): Promise<(finding: Finding) => { pr: number } | null>;
}

export const jobIdFor = (finding: Finding): string =>
  `job-${crypto.createHash('sha256').update([finding.lane, finding.data?.['flakyDiagnosisId'] ?? finding.findingId].join('|')).digest('hex').slice(0, 16)}`;

export const FLAKY_DIAGNOSIS_STEP = 'scout-flaky-diagnosis';
export type FlakyDiagnosis = { readonly summary: string; readonly job?: JobRecord };

type ScoutContext = RoleContext & {
  readonly tools: ScoutTools;
  readonly runId: string;
  readonly maxJobs: number;
  readonly note: (jobId: string, text: string) => void;
  readonly report?: (result: string) => void;
};

async function select(context: ScoutContext, detected?: JobRecord): Promise<JobRecord[]> {
  const rows = (await context.journal.records()).filter((row) => row.status === 'succeeded');
  const jobs = rows.filter((row) => row.stepId === 'job');
  const admitted = await Promise.all(jobs.map(({ jobId }) => recorded<{ runId?: string }>(context, jobId, 'job')));
  const slots = context.maxJobs - admitted.filter((job) => job?.runId === context.runId).length;
  if (slots <= 0) {
    if (!detected) context.report?.('admission cap reached; no scan');
    return [];
  }
  const { repoBase, findings } = detected ? { repoBase: detected.repoBase, findings: [detected.finding] }
    : await context.tools.listFindings(context.signal);
  // A diagnosis survives a full admission cap. Reconsider it on a future tick at the same commit.
  const deferred = !detected && context.tools.diagnoseFlaky
    ? await Promise.all(rows.filter((row) => row.stepId === FLAKY_DIAGNOSIS_STEP)
      .map((row) => recorded<FlakyDiagnosis>(context, row.jobId, row.stepId)))
    : [];
  const seen = new Set(jobs.map(({ jobId }) => jobId));
  const batch: JobRecord[] = [];
  let openPrFor: Awaited<ReturnType<ScoutTools['openPrLookup']>> | undefined;
  for (const finding of [...deferred.flatMap((d) => d?.job?.repoBase === repoBase ? [d.job.finding] : []), ...findings]) {
    if (batch.length >= slots) break;
    const jobId = jobIdFor(finding);
    if (seen.has(jobId) || await recorded(context, jobId, 'published')) continue;
    openPrFor ??= await context.tools.openPrLookup();
    const open = openPrFor(finding);
    if (open) {
      context.note(jobId, `open PR #${open.pr} already covers ${finding.findingId}; nothing spent`);
      continue;
    }
    seen.add(jobId);
    batch.push({ finding, repoBase });
  }
  if (!detected) context.report?.(`found ${findings.length} Sonar candidate(s); admitted ${batch.length}`);
  return batch;
}

export async function handle(
  message: CrewMessage,
  context: ScoutContext,
): Promise<Outgoing[]> {
  if (message.kind !== 'tick' && message.kind !== 'flaky_detected') return [];
  // Replay exact handoffs if killed between recording admissions and sending them.
  const tick = `scout-batch:${context.runId}`;
  let batch = await recorded<JobRecord[]>(context, message.jobId, tick);
  if (!batch) {
    if (message.kind === 'tick') {
      batch = await select(context);
    } else {
      const diagnose = context.tools.diagnoseFlaky;
      if (!diagnose) return [];
      let diagnosis = await recorded<FlakyDiagnosis>(context, message.jobId, FLAKY_DIAGNOSIS_STEP);
      if (!diagnosis) {
        diagnosis = await diagnose(message.detection, context.runId, context.signal);
        await record(context, message.jobId, FLAKY_DIAGNOSIS_STEP, diagnosis);
      }
      batch = diagnosis.job ? await select(context, diagnosis.job) : [];
      const decision = !diagnosis.job ? 'no repair' : batch.length ? 'repair admitted' : 'repair not admitted';
      context.report?.(`${decision}: ${diagnosis.summary}`);
    }
    await record(context, message.jobId, tick, batch);
  } else {
    context.report?.(`replaying ${batch.length} recorded admission(s)`);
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
