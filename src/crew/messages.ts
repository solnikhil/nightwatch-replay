/**
 * Crew messages: the JSON bodies roles send each other through the mailbox, and the tri-state test outcome.
 * Validators reject bad shapes. A test outcome is never a boolean, and nothing here turns one into a boolean.
 */

export const TEST_OUTCOMES = ['pass', 'fail', 'not_run'] as const;
export type TestOutcome = (typeof TEST_OUTCOMES)[number];

/** An outcome with its reason. `reason` is required for `not_run` so a skipped check always says why. */
export interface TestRun {
  readonly outcome: TestOutcome;
  readonly reason?: string;
}

export class MessageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MessageError';
  }
}

export function parseTestOutcome(value: unknown): TestOutcome {
  if (typeof value === 'string' && (TEST_OUTCOMES as readonly string[]).includes(value)) {
    return value as TestOutcome;
  }
  // Booleans, numbers and "passed" strings are refused on purpose: they are how not_run became "pass" before.
  throw new MessageError(`test outcome must be one of ${TEST_OUTCOMES.join(', ')}; got ${JSON.stringify(value)}`);
}

export function parseTestRun(value: unknown): TestRun {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new MessageError('test run must be an object {outcome, reason?}');
  }
  const raw = value as Record<string, unknown>;
  const outcome = parseTestOutcome(raw['outcome']);
  const reason = raw['reason'];
  if (reason !== undefined && typeof reason !== 'string') throw new MessageError('test run reason must be a string');
  if (outcome === 'not_run' && (typeof reason !== 'string' || reason.trim() === '')) {
    throw new MessageError('a not_run test run needs a reason');
  }
  return reason === undefined ? { outcome } : { outcome, reason };
}

interface MessageBase {
  readonly jobId: string;
  /** 1 for the first attempt, 2 for the one allowed retry. Never more. */
  readonly attempt: number;
  readonly commit?: string;
}

export type CrewMessage =
  | (MessageBase & { kind: 'tick'; reason: string })
  | (MessageBase & { kind: 'flaky_detected'; detection: import('../types.js').FlakyDetectionResult })
  | (MessageBase & { kind: 'fix_job'; finding: Record<string, unknown>; repoBase: string; budgetUsd: number })
  | (MessageBase & { kind: 'retry_job'; reason: string; budgetUsd: number })
  | (MessageBase & { kind: 'candidate'; commit: string; worktree: string; spendUsd: number })
  | (MessageBase & { kind: 'fix_failed' | 'not_reproduced'; reason: string })
  | (MessageBase & {
      kind: 'verified';
      commit: string;
      evidence: Record<string, unknown>;
      publicTests: TestRun;
      additiveTests: TestRun;
    })
  | (MessageBase & { kind: 'rejected'; reason: string })
  /** `draft`: passed everything, but the run was not allowed to mark it ready. */
  | (MessageBase & { kind: 'pr_ready'; pr: number; commit: string; draft?: boolean; outcomeId?: string })
  | (MessageBase & { kind: 'pr_blocked'; pr: number; commit: string; reason: string; outcomeId?: string })
  | (MessageBase & { kind: 'recheck'; pr: number })
  | (MessageBase & { kind: 'flaky_rerun'; pr: number })
  | (MessageBase & { kind: 'needs_human'; reason: string });

export type CrewMessageKind = CrewMessage['kind'];

type FieldType = 'string' | 'number' | 'object' | 'testrun';
const SPECS: Record<CrewMessageKind, Record<string, FieldType>> = {
  tick: { reason: 'string' },
  flaky_detected: { detection: 'object' },
  fix_job: { finding: 'object', repoBase: 'string', budgetUsd: 'number' },
  retry_job: { reason: 'string', budgetUsd: 'number' },
  candidate: { commit: 'string', worktree: 'string', spendUsd: 'number' },
  fix_failed: { reason: 'string' },
  not_reproduced: { reason: 'string' },
  verified: { commit: 'string', evidence: 'object', publicTests: 'testrun', additiveTests: 'testrun' },
  rejected: { reason: 'string' },
  pr_ready: { pr: 'number', commit: 'string' },
  pr_blocked: { pr: 'number', commit: 'string', reason: 'string' },
  recheck: { pr: 'number' },
  flaky_rerun: { pr: 'number' },
  needs_human: { reason: 'string' },
};

export const CREW_MESSAGE_KINDS = Object.keys(SPECS) as CrewMessageKind[];

function checkField(kind: string, name: string, type: FieldType, value: unknown): void {
  const bad = (what: string) => {
    throw new MessageError(`${kind}.${name} must be ${what}`);
  };
  if (type === 'string') {
    if (typeof value !== 'string' || value.trim() === '') bad('a non-empty string');
  } else if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) bad('a finite number >= 0');
  } else if (type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) bad('an object');
  } else {
    parseTestRun(value);
  }
}

/** Parses a mailbox body (string or object) into a typed message, or throws MessageError. */
export function validateMessage(input: unknown): CrewMessage {
  let raw: unknown = input;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new MessageError('message body is not valid JSON');
    }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new MessageError('message must be an object');
  const body = raw as Record<string, unknown>;
  const kind = body['kind'];
  if (typeof kind !== 'string' || !(kind in SPECS)) {
    throw new MessageError(`unknown message kind ${JSON.stringify(kind)}`);
  }
  const jobId = body['jobId'];
  if (typeof jobId !== 'string' || jobId.trim() === '') throw new MessageError(`${kind}.jobId must be a non-empty string`);
  const attempt = body['attempt'];
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 1) {
    throw new MessageError(`${kind}.attempt must be an integer >= 1`);
  }
  if (attempt > 2) throw new MessageError(`${kind}.attempt ${attempt} exceeds the single allowed retry`);
  const commit = body['commit'];
  if (commit !== undefined && (typeof commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(commit))) {
    throw new MessageError(`${kind}.commit must be a hex commit id`);
  }
  for (const [name, type] of Object.entries(SPECS[kind as CrewMessageKind])) {
    checkField(kind, name, type, body[name]);
    if (name === 'commit' && !/^[0-9a-f]{7,64}$/i.test(String(body[name]))) {
      throw new MessageError(`${kind}.commit must be a hex commit id`);
    }
  }
  if ((kind === 'pr_ready' || kind === 'pr_blocked') && body['outcomeId'] !== undefined) {
    checkField(kind, 'outcomeId', 'string', body['outcomeId']);
  }
  if (kind === 'pr_ready' || kind === 'pr_blocked' || kind === 'recheck' || kind === 'flaky_rerun') {
    if (!Number.isInteger(body['pr'])) throw new MessageError(`${kind}.pr must be an integer`);
  }
  return body as unknown as CrewMessage;
}

export function encodeMessage(message: CrewMessage): string {
  return JSON.stringify(validateMessage(message));
}
