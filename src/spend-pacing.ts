const EPSILON_USD = 1e-9;

function roundUsd(value: number): number {
  return Number(value.toFixed(6));
}

const DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
};

function isDigitChar(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isLetterChar(ch: string): boolean {
  return ch >= 'a' && ch <= 'z';
}

function parsePlainNumberMs(trimmed: string, spec: string): number | null {
  let dotSeen = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '.' && !dotSeen) {
      dotSeen = true;
      continue;
    }
    if (!isDigitChar(ch)) return null;
  }
  const ms = Number(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(`Invalid numeric duration: ${spec}`);
  }
  return Math.round(ms);
}

/**
 * Parses a human-readable duration string (e.g. "1h", "30m", "1h30m", "45s", "500ms")
 * or a positive numeric millisecond value into milliseconds.
 */
export function parseDurationMs(spec: string | number): number {
  if (typeof spec === 'number') {
    if (!Number.isFinite(spec) || spec <= 0) {
      throw new Error(`Invalid duration: ${spec}`);
    }
    return Math.round(spec);
  }

  const trimmed = spec.trim().toLowerCase();
  if (!trimmed) {
    throw new Error('Duration string must not be empty.');
  }

  const plainMs = parsePlainNumberMs(trimmed, spec);
  if (plainMs !== null) {
    return plainMs;
  }

  let totalMs = 0;
  let cursor = 0;
  while (cursor < trimmed.length) {
    const numStart = cursor;
    let dotSeen = false;
    while (cursor < trimmed.length) {
      const ch = trimmed[cursor];
      if (isDigitChar(ch)) {
        cursor += 1;
      } else if (ch === '.' && !dotSeen) {
        dotSeen = true;
        cursor += 1;
      } else {
        break;
      }
    }
    const numStr = trimmed.slice(numStart, cursor);
    const unitStart = cursor;
    while (cursor < trimmed.length && isLetterChar(trimmed[cursor])) {
      cursor += 1;
    }
    const unit = trimmed.slice(unitStart, cursor);
    const amount = Number(numStr);
    const mult = DURATION_UNIT_MS[unit];
    if (!numStr || !Number.isFinite(amount) || mult === undefined) {
      throw new Error(`Invalid duration format: "${spec}"`);
    }
    totalMs += amount * mult;
  }

  if (!Number.isFinite(totalMs) || totalMs <= 0) {
    throw new Error(`Invalid duration format: "${spec}"`);
  }

  return Math.round(totalMs);
}

export interface SpendPacingConfig {
  /** Hard total spend cap across the entire shift (USD). */
  readonly shiftBudgetCapUsd: number;
  /** Per-session Tirion cost cap & pre-launch reservation amount (USD). */
  readonly perSessionCapUsd: number;
  /** Epoch ms when the shift started (preserved across crash/resume). */
  readonly shiftStartedAtMs: number;
  /** Planned total shift duration in milliseconds. */
  readonly shiftDurationMs: number;
  /**
   * Tail reserve before the shift deadline by which 100% of the shift cap unlocks,
   * so the final paced session still has time to run. Defaults to min(15% of duration, 5 min).
   */
  readonly tailReserveMs?: number;
  /**
   * Minimum remaining shift window required to start a new task.
   * Defaults to min(5% of duration, 60s).
   */
  readonly minLaunchWindowMs?: number;
}

export type PacingDecisionKind =
  | 'allow'
  | 'wait_for_pacing'
  | 'budget_exhausted'
  | 'shift_window_ending';

export interface SpendPacingEvaluation {
  readonly decision: PacingDecisionKind;
  readonly shiftBudgetCapUsd: number;
  readonly perSessionCapUsd: number;
  readonly committedUsd: number;
  readonly remainingUsd: number;
  readonly pacedAllowanceUsd: number;
  readonly pacedHeadroomUsd: number;
  readonly waitMs: number;
  readonly nextLaunchAt: string | null;
  readonly reason: string;
}

function validatePacingInputs(config: SpendPacingConfig, committedUsd: number, nowMs: number): void {
  if (!Number.isFinite(config.shiftBudgetCapUsd) || config.shiftBudgetCapUsd <= 0) {
    throw new Error(`shiftBudgetCapUsd must be > 0 (got ${config.shiftBudgetCapUsd})`);
  }
  if (!Number.isFinite(config.perSessionCapUsd) || config.perSessionCapUsd <= 0) {
    throw new Error(`perSessionCapUsd must be > 0 (got ${config.perSessionCapUsd})`);
  }
  if (!Number.isFinite(config.shiftDurationMs) || config.shiftDurationMs <= 0) {
    throw new Error(`shiftDurationMs must be > 0 (got ${config.shiftDurationMs})`);
  }
  if (!Number.isFinite(config.shiftStartedAtMs) || !Number.isFinite(nowMs)) {
    throw new Error('Shift timestamps must be finite numbers.');
  }
  if (!Number.isFinite(committedUsd) || committedUsd < 0) {
    throw new Error(`committedUsd must be >= 0 (got ${committedUsd})`);
  }
}

/**
 * Evaluates whether the overnight shift may reserve and launch another repair session now,
 * must wait for the even-pacing envelope to unlock the next reservation, or must stop
 * because remaining budget cannot cover a reservation or the shift window is ending.
 *
 * Invariants:
 *  - Never allows committedUsd + perSessionCapUsd > shiftBudgetCapUsd.
 *  - Unknown usage keeps its reservation inside committedUsd.
 *  - At t=0, allows one initial reservation (provided perSessionCapUsd <= shiftBudgetCapUsd),
 *    then smoothly unlocks the remainder (shiftBudgetCapUsd - perSessionCapUsd) linearly across
 *    effectivePacingDurationMs so the shift cannot burn the entire cap early.
 */
export function evaluateSpendPacing(
  config: SpendPacingConfig,
  committedUsd: number,
  nowMs: number = Date.now(),
): SpendPacingEvaluation {
  validatePacingInputs(config, committedUsd, nowMs);

  const shiftBudgetCapUsd = roundUsd(config.shiftBudgetCapUsd);
  const perSessionCapUsd = roundUsd(config.perSessionCapUsd);
  const committed = roundUsd(committedUsd);
  const remainingUsd = Math.max(0, roundUsd(shiftBudgetCapUsd - committed));
  const deadlineAtMs = config.shiftStartedAtMs + config.shiftDurationMs;
  const timeLeftMs = deadlineAtMs - nowMs;

  const defaultTail = Math.min(Math.floor(config.shiftDurationMs * 0.15), 300_000);
  const tailReserveMs = Math.max(
    0,
    Math.min(config.shiftDurationMs - 1, config.tailReserveMs ?? defaultTail),
  );
  const defaultMinLaunch = Math.min(Math.floor(config.shiftDurationMs * 0.05), 60_000);
  const minLaunchWindowMs = Math.max(
    0,
    Math.min(config.shiftDurationMs, config.minLaunchWindowMs ?? defaultMinLaunch),
  );

  const effectivePacingDurationMs = Math.max(1, config.shiftDurationMs - tailReserveMs);
  const elapsedMs = Math.max(0, nowMs - config.shiftStartedAtMs);
  const progress = Math.min(1, elapsedMs / effectivePacingDurationMs);
  const spanUsd = Math.max(0, roundUsd(shiftBudgetCapUsd - perSessionCapUsd));
  const pacedAllowanceUsd = Math.min(
    shiftBudgetCapUsd,
    roundUsd(perSessionCapUsd + spanUsd * progress),
  );
  const pacedHeadroomUsd = Math.max(0, roundUsd(pacedAllowanceUsd - committed));

  if (timeLeftMs <= 0) {
    return {
      decision: 'shift_window_ending',
      shiftBudgetCapUsd,
      perSessionCapUsd,
      committedUsd: committed,
      remainingUsd,
      pacedAllowanceUsd,
      pacedHeadroomUsd,
      waitMs: 0,
      nextLaunchAt: null,
      reason: 'Shift duration deadline reached.',
    };
  }

  if (perSessionCapUsd > remainingUsd + EPSILON_USD) {
    return {
      decision: 'budget_exhausted',
      shiftBudgetCapUsd,
      perSessionCapUsd,
      committedUsd: committed,
      remainingUsd,
      pacedAllowanceUsd,
      pacedHeadroomUsd,
      waitMs: 0,
      nextLaunchAt: null,
      reason: `Remaining shift budget $${remainingUsd.toFixed(4)} cannot cover per-session reservation $${perSessionCapUsd.toFixed(4)} (cap $${shiftBudgetCapUsd.toFixed(2)}, committed $${committed.toFixed(4)}).`,
    };
  }

  if (committed + perSessionCapUsd <= pacedAllowanceUsd + EPSILON_USD) {
    if (timeLeftMs < minLaunchWindowMs) {
      return {
        decision: 'shift_window_ending',
        shiftBudgetCapUsd,
        perSessionCapUsd,
        committedUsd: committed,
        remainingUsd,
        pacedAllowanceUsd,
        pacedHeadroomUsd,
        waitMs: 0,
        nextLaunchAt: null,
        reason: `Only ${Math.round(timeLeftMs / 1000)}s left in shift window (below minimum launch window ${Math.round(minLaunchWindowMs / 1000)}s).`,
      };
    }

    return {
      decision: 'allow',
      shiftBudgetCapUsd,
      perSessionCapUsd,
      committedUsd: committed,
      remainingUsd,
      pacedAllowanceUsd,
      pacedHeadroomUsd,
      waitMs: 0,
      nextLaunchAt: new Date(nowMs).toISOString(),
      reason: `Pacing allows launch: committed $${committed.toFixed(4)} + reserve $${perSessionCapUsd.toFixed(4)} <= paced allowance $${pacedAllowanceUsd.toFixed(4)} (cap $${shiftBudgetCapUsd.toFixed(2)}).`,
    };
  }

  const neededElapsedMs = Math.ceil((committed / spanUsd) * effectivePacingDurationMs);
  const targetLaunchAtMs = config.shiftStartedAtMs + neededElapsedMs;
  const waitMs = Math.max(1, targetLaunchAtMs - nowMs);

  if (targetLaunchAtMs + minLaunchWindowMs > deadlineAtMs) {
    return {
      decision: 'shift_window_ending',
      shiftBudgetCapUsd,
      perSessionCapUsd,
      committedUsd: committed,
      remainingUsd,
      pacedAllowanceUsd,
      pacedHeadroomUsd,
      waitMs: 0,
      nextLaunchAt: null,
      reason: `Next paced slot at ${new Date(targetLaunchAtMs).toISOString()} falls too close to shift deadline ${new Date(deadlineAtMs).toISOString()}.`,
    };
  }

  return {
    decision: 'wait_for_pacing',
    shiftBudgetCapUsd,
    perSessionCapUsd,
    committedUsd: committed,
    remainingUsd,
    pacedAllowanceUsd,
    pacedHeadroomUsd,
    waitMs,
    nextLaunchAt: new Date(targetLaunchAtMs).toISOString(),
    reason: `Even pacing wait (${Math.ceil(waitMs / 1000)}s): committed $${committed.toFixed(4)} + reserve $${perSessionCapUsd.toFixed(4)} exceeds current paced allowance $${pacedAllowanceUsd.toFixed(4)}.`,
  };
}
