/** What every role gets and returns. A role does one unit of work and says who should hear what, and why. */
import type { CrewBudget } from '../budget.js';
import type { CrewJournal } from '../journal.js';
import type { CrewRole } from '../mailbox.js';
import type { CrewMessage, TestRun } from '../messages.js';

export type WorkLane = 'repair' | 'additive_test' | 'flaky';

export interface Finding {
  readonly lane: WorkLane;
  readonly findingId: string;
  readonly ruleId: string;
  readonly file: string;
  readonly symbol: string;
  readonly title: string;
  /** How the change is checked, e.g. "behavioural replay" or "static re-check". Printed in the PR body. */
  readonly evidenceKind: string;
  /** Where the finding came from, e.g. "sonarqube" or "coverage gap". */
  readonly provenance: string;
  /** Lane-specific input for the real tools. */
  readonly data?: Record<string, unknown>;
}

/** Stored once per job by Scout, so later roles never depend on what an earlier message claimed. */
export interface JobRecord {
  readonly finding: Finding;
  readonly repoBase: string;
}

export interface RoleContext {
  readonly journal: CrewJournal;
  readonly budget: CrewBudget;
  readonly now: () => number;
  readonly signal: AbortSignal;
}

export interface Outgoing {
  readonly to: CrewRole;
  readonly message: CrewMessage;
  readonly why: string;
}

export type VerifiedMessage = Extract<CrewMessage, { kind: 'verified' }>;
export type PublicTestsRun = TestRun & { readonly files: readonly string[] };

export async function jobRecord(context: RoleContext, jobId: string): Promise<JobRecord> {
  const stored = await context.journal.result<{ json: string }>(jobId, 'job');
  if (!stored) throw new Error(`no job record for ${jobId}`);
  return JSON.parse(stored.json) as JobRecord;
}

/** Records a result already in hand; a later run reads it instead of redoing the work. */
export async function record(context: RoleContext, jobId: string, stepId: string, value: unknown): Promise<void> {
  context.signal.throwIfAborted();
  await context.journal.step(jobId, stepId, () => ({ json: JSON.stringify(value) }));
}

export async function recorded<T>(context: RoleContext, jobId: string, stepId: string): Promise<T | undefined> {
  const stored = await context.journal.result<{ json: string }>(jobId, stepId);
  return stored ? (JSON.parse(stored.json) as T) : undefined;
}
