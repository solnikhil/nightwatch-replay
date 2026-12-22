/**
 * Verifier: reruns the evidence from a clean checkout of the commit. It takes only the commit id from the Fixer;
 * no claim or test result in the message is read. One rejection goes back to the Fixer, the second to a person.
 */
import { rejects } from '../honest.js';
import type { CrewMessage, TestRun } from '../messages.js';
import { jobRecord, record, recorded, type JobRecord, type Outgoing, type PublicTestsRun, type RoleContext } from './role.js';

export interface CleanCheckout {
  readonly dir: string;
  dispose(): Promise<void> | void;
}

export interface VerifierTools {
  checkout(jobId: string, commit: string): Promise<CleanCheckout>;
  /** The lane's own check of the finding (replay, static re-check, flaky rounds) and the scope rules. */
  checkEvidence(
    dir: string,
    job: JobRecord,
    commit: string,
    signal: AbortSignal,
  ): Promise<{ run: TestRun; detail: Record<string, unknown> }>;
  publicTests(dir: string, job: JobRecord): Promise<PublicTestsRun>;
  additiveTests(dir: string, job: JobRecord): Promise<TestRun>;
  writeReceipt(input: { jobId: string; commit: string; evidence: Record<string, unknown> }): Promise<string>;
}

interface Verdict {
  readonly rejection?: string;
  readonly evidence: Record<string, unknown>;
  readonly publicTests: TestRun;
  readonly additiveTests: TestRun;
}

async function judge(
  tools: VerifierTools,
  job: JobRecord,
  jobId: string,
  commit: string,
  signal: AbortSignal,
): Promise<Verdict> {
  const checkout = await tools.checkout(jobId, commit);
  try {
    const check = await tools.checkEvidence(checkout.dir, job, commit, signal);
    const { files, ...publicTests } = await tools.publicTests(checkout.dir, job);
    const additiveTests = await tools.additiveTests(checkout.dir, job);
    const evidence = {
      ...check.detail,
      // What the check itself found, over the Scout's estimate.
      evidenceKind: check.detail['replayEvidenceKind'] ?? job.finding.evidenceKind,
      provenance: check.detail['replayProvenance'] ?? job.finding.provenance,
      publicTestFiles: files,
      check: check.run.outcome,
    };
    // The finding's own check must actually pass; skipped public tests are reported, not rejected.
    const rejection =
      check.run.outcome !== 'pass'
        ? `evidence check ${check.run.outcome}: ${check.run.reason ?? 'no reason given'}`
        : rejects(publicTests.outcome, additiveTests.outcome)
          ? `tests failed: ${publicTests.reason ?? additiveTests.reason ?? files.join(', ')}`
          : undefined;
    if (rejection) return { rejection, evidence, publicTests, additiveTests };
    const receiptId = await tools.writeReceipt({ jobId, commit, evidence: { ...evidence, publicTests, additiveTests } });
    return { evidence: { ...evidence, receiptId }, publicTests, additiveTests };
  } finally {
    await checkout.dispose();
  }
}

export async function handle(message: CrewMessage, context: RoleContext & { readonly tools: VerifierTools }): Promise<Outgoing[]> {
  if (message.kind !== 'candidate') return [];
  const { jobId, attempt, commit } = message;
  const step = `verify-a${attempt}`;
  let verdict = await recorded<Verdict>(context, jobId, step);
  if (!verdict) {
    verdict = await judge(context.tools, await jobRecord(context, jobId), jobId, commit, context.signal);
    context.signal.throwIfAborted();
    await record(context, jobId, step, verdict);
  }
  const { rejection, evidence, publicTests, additiveTests } = verdict;
  if (rejection === undefined) {
    return [
      {
        to: 'publisher',
        message: { kind: 'verified', jobId, attempt, commit, evidence, publicTests, additiveTests },
        why: `verified from a clean checkout; public tests ${publicTests.outcome}`,
      },
    ];
  }
  if (attempt === 1) {
    return [
      {
        to: 'fixer',
        message: { kind: 'retry_job', jobId, attempt: 2, reason: rejection, budgetUsd: context.budget.capFor(2) },
        why: `rejected once: ${rejection}`,
      },
    ];
  }
  return [
    {
      to: 'reporter',
      message: { kind: 'needs_human', jobId, attempt, commit, reason: `rejected twice: ${rejection}` },
      why: `rejected twice: ${rejection}`,
    },
  ];
}
