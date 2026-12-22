/**
 * Crew journal: every side effect is two short steps, "intent" before it runs and "result" right after.
 * Built on Omega's durable-task epoch: a step with a recorded result is returned from the journal, not run again.
 * A step left `started` by a killed process is refused until its claim lease passes (JournalBusyError), so two
 * drivers can never both run it. Keep step handlers short; do the long paid or slow work between two steps.
 */
import {
  FileOmegaDurableTaskJournalStore,
  runOmegaDurableTaskEpoch,
  type JsonValue,
  type OmegaDurableTaskJournalStore,
} from '@future-agi/omega-core';

export const DEFAULT_STEP_LEASE_MS = 60_000;
const EPOCH_ID = 'crew';

export class JournalBusyError extends Error {
  constructor(
    readonly jobId: string,
    readonly stepId: string,
    detail: string,
  ) {
    super(`journal step ${jobId}/${stepId} is held by another driver or an unfinished run: ${detail}`);
    this.name = 'JournalBusyError';
  }
}

export class JournalStepError extends Error {
  constructor(
    readonly jobId: string,
    readonly stepId: string,
    detail: string,
  ) {
    super(`journal step ${jobId}/${stepId} failed: ${detail}`);
    this.name = 'JournalStepError';
  }
}

export interface StepOutcome<T extends JsonValue> {
  readonly result: T;
  /** True when the result came from the journal and the function did not run. */
  readonly replayed: boolean;
}

export class CrewJournal {
  private readonly orphaned = new Map<string, Set<string>>();

  /** Authorize one takeover per orphaned step, only after acquiring the controller lease. */
  async recoverClaims(): Promise<void> {
    for (const r of await this.store.list({ epochId: EPOCH_ID, status: 'started' })) {
      const steps = this.orphaned.get(r.taskId) ?? new Set<string>();
      steps.add(r.stepId);
      this.orphaned.set(r.taskId, steps);
    }
  }

  constructor(
    private readonly store: OmegaDurableTaskJournalStore,
    private readonly leaseMs: number = DEFAULT_STEP_LEASE_MS,
  ) {}

  static open(file: string, leaseMs?: number): CrewJournal {
    // Never prune: a night's records are small and the Reporter reads them all.
    return new CrewJournal(
      new FileOmegaDurableTaskJournalStore(file, { maxTerminalRecords: Infinity }),
      leaseMs,
    );
  }

  /**
   * Runs `fn` once for (jobId, stepId). A second call, in this or a later process, returns the recorded result.
   * Throws JournalBusyError if an earlier run of the step has no result yet and its claim is still live, and
   * JournalStepError if `fn` threw (the error is journaled, and the step may be retried after its lease).
   */
  async step<T extends JsonValue>(jobId: string, stepId: string, fn: () => Promise<T> | T): Promise<StepOutcome<T>> {
    const receipt = await runOmegaDurableTaskEpoch({
      taskId: jobId,
      epochId: EPOCH_ID,
      journal: this.store,
      claimLeaseMs: this.leaseMs,
      ...(this.orphaned.get(jobId)?.delete(stepId) ? { takeOverStepIds: [stepId] } : {}),
      steps: [
        {
          stepId,
          stepKind: 'activity',
          handler: async () => ({ result: await fn() }),
        },
      ],
    });
    const stepReceipt = receipt.steps.find((s) => s.stepId === stepId);
    if (!stepReceipt) throw new JournalStepError(jobId, stepId, 'no step receipt returned');
    if (stepReceipt.status === 'succeeded') {
      return { result: stepReceipt.result as T, replayed: stepReceipt.replayed };
    }
    const error = stepReceipt.error ?? 'unknown error';
    if (/claim|lease|in progress|interrupted|started/i.test(error)) throw new JournalBusyError(jobId, stepId, error);
    throw new JournalStepError(jobId, stepId, error);
  }

  /** The recorded result of a step, or undefined if it has none. Never runs anything. */
  async result<T extends JsonValue>(jobId: string, stepId: string): Promise<T | undefined> {
    const records = await this.store.list({ taskId: jobId, epochId: EPOCH_ID });
    const done = records.find((r) => r.stepId === stepId && r.status === 'succeeded');
    return done ? (done.result as T) : undefined;
  }

  /** Every record, for the Reporter. */
  async records(): Promise<Array<{ jobId: string; stepId: string; status: string; at: string }>> {
    const records = await this.store.list({});
    return records.map((r) => ({ jobId: r.taskId, stepId: r.stepId, status: r.status, at: r.updatedAt }));
  }
}
