/**
 * Crew budget: a reservation row is written (and flushed) before a paid session starts, and settled after.
 * A reservation with no settle row (the process was killed) stays charged at its full amount, so dying can never
 * bypass the cap. A crash retry is a new reservation inside the same nightly cap. Appends only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { appendLine } from './append.js';
import { evaluateSpendPacing, type PacingDecisionKind } from '../spend-pacing.js';

export interface BudgetConfig {
  readonly nightCapUsd: number;
  readonly perJobCapUsd: number;
  /** Fraction of the per-job cap given to the one allowed retry. Default 0.5. */
  readonly retryFraction?: number;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly now?: () => number;
}

interface ReserveRow {
  readonly t: 'reserve';
  readonly id: string;
  readonly jobId: string;
  readonly attempt: number;
  readonly usd: number;
  readonly at: string;
}
interface SettleRow {
  readonly t: 'settle';
  readonly id: string;
  readonly usd: number;
  readonly at: string;
  /** The session was cut off by a service limit, so it does not count against the job's sessions. */
  readonly limited?: boolean;
}
export type BudgetRow = ReserveRow | SettleRow;

export type ReserveResult =
  | { readonly ok: true; readonly id: string; readonly usd: number }
  | {
      readonly ok: false;
      readonly decision: PacingDecisionKind | 'invalid';
      readonly reason: string;
      readonly waitMs: number;
    };

/** Unreadable lines that may have been reservations. A torn settle row leaves its reservation charged anyway. */
export function countTornReservations(text: string): number {
  return text.split('\n').filter((line) => {
    if (!line.trim() || line.startsWith('{"t":"s')) return false;
    try {
      JSON.parse(line);
      return false;
    } catch {
      return true;
    }
  }).length;
}

export class CrewBudget {
  private readonly now: () => number;

  constructor(
    readonly file: string,
    private readonly config: BudgetConfig,
  ) {
    if (!(config.nightCapUsd > 0) || !(config.perJobCapUsd > 0)) throw new Error('budget caps must be > 0');
    this.now = config.now ?? Date.now;
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  /** Cap for one session: the per-job cap, or the retry fraction of it for attempt 2. */
  capFor(attempt: number): number {
    return attempt <= 1 ? this.config.perJobCapUsd : this.config.perJobCapUsd * (this.config.retryFraction ?? 0.5);
  }

  rows(): BudgetRow[] {
    if (!fs.existsSync(this.file)) return [];
    const rows: BudgetRow[] = [];
    for (const line of fs.readFileSync(this.file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as BudgetRow;
        if ((row.t === 'reserve' || row.t === 'settle') && typeof row.id === 'string' && Number.isFinite(row.usd)) {
          rows.push(row);
        }
      } catch {
        // A torn last line from a kill is skipped; nothing before it is lost.
      }
    }
    return rows;
  }

  /** Settled spend plus every unsettled reservation at its full amount. */
  committedUsd(): number {
    const settled = new Map<string, number>();
    for (const row of this.rows()) if (row.t === 'settle' && !settled.has(row.id)) settled.set(row.id, row.usd);
    let total = 0;
    for (const row of this.rows()) if (row.t === 'reserve') total += settled.get(row.id) ?? row.usd;
    total += this.tornReservations() * this.config.perJobCapUsd;
    return Number(total.toFixed(6));
  }

  private tornReservations(): number {
    return fs.existsSync(this.file) ? countTornReservations(fs.readFileSync(this.file, 'utf8')) : 0;
  }

  /** Reservations with no settle row: sessions whose spend is unknown. */
  unsettled(): ReserveRow[] {
    const settled = new Set(this.rows().filter((r) => r.t === 'settle').map((r) => r.id));
    return this.rows().filter((r): r is ReserveRow => r.t === 'reserve' && !settled.has(r.id));
  }

  private pacing(usd: number, nowMs: number) {
    return evaluateSpendPacing(
      {
        shiftBudgetCapUsd: this.config.nightCapUsd,
        perSessionCapUsd: usd,
        shiftStartedAtMs: this.config.startedAtMs,
        shiftDurationMs: this.config.durationMs,
      },
      this.committedUsd(),
      nowMs,
    );
  }

  /** True while a full session must wait for its paced slot: a delay, not a refusal. */
  mustWait(): boolean {
    return this.pacing(this.capFor(1), this.now()).decision === 'wait_for_pacing';
  }

  /** Reserves spend for one session, or says why not. Writes the row before returning ok. */
  reserve(jobId: string, attempt: number): ReserveResult {
    const usd = this.capFor(attempt);
    const nowMs = this.now();
    const evaluation = this.pacing(usd, nowMs);
    if (evaluation.decision !== 'allow') {
      return { ok: false, decision: evaluation.decision, reason: evaluation.reason, waitMs: evaluation.waitMs };
    }
    const id = `rsv-${jobId}-a${attempt}-${nowMs.toString(36)}-${this.rows().length}`;
    this.append({ t: 'reserve', id, jobId, attempt, usd, at: new Date(nowMs).toISOString() });
    return { ok: true, id, usd };
  }

  /** Records what a session really cost. The first settle row for a reservation wins. */
  settle(reservationId: string, actualUsd: number, limited = false): void {
    if (!Number.isFinite(actualUsd) || actualUsd < 0) throw new Error('actual spend must be a number >= 0');
    if (!this.rows().some((r) => r.t === 'reserve' && r.id === reservationId)) {
      throw new Error(`unknown reservation ${reservationId}`);
    }
    this.append({ t: 'settle', id: reservationId, usd: actualUsd, at: new Date(this.now()).toISOString(), ...(limited ? { limited } : {}) });
  }

  /** Paid sessions that count against a (job, attempt): all but those a service limit cut off. */
  sessions(jobId: string, attempt: number): number {
    const rows = this.rows();
    const limited = new Set(rows.flatMap((r) => (r.t === 'settle' && r.limited ? [r.id] : [])));
    return rows.filter((r) => r.t === 'reserve' && r.jobId === jobId && r.attempt === attempt && !limited.has(r.id)).length;
  }

  /** True once the night cap leaves no room for even a retry-sized session. */
  exhausted(): boolean {
    return this.config.nightCapUsd - this.committedUsd() < this.capFor(2);
  }

  private append(row: BudgetRow): void {
    appendLine(this.file, JSON.stringify(row));
  }
}
