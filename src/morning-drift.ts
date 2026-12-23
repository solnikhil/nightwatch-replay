import fs from 'node:fs';
import path from 'node:path';
import { buildDriftEntry, type DriftReportEntry } from './drift-report.js';
import { NightwatchLedgerStore } from './ledger-store.js';
import {
  WATCH_STATE_FILE,
  readWatchState,
  summarizeFlakyCount,
  type FlakyCount,
  type TimeAccounting,
} from './watch-shift.js';
import type { DriftOutcomeRecord } from './types.js';

export interface MorningDriftEntry {
  readonly prId: string;
  readonly headCommit: string;
  readonly outcome: string;
  readonly description: string;
  /** Upstream commit at which the current outcome first appeared. */
  readonly causedByUpstreamCommit: string | null;
  readonly conflictFiles: readonly string[];
  readonly reason: string | null;
  readonly method: string | null;
}

export interface MorningDriftSection {
  /** Broken, conflicting or obsolete PRs: a human has to look. Shown first. */
  readonly needsHuman: readonly MorningDriftEntry[];
  readonly stillValid: readonly MorningDriftEntry[];
  /** Everything else, reported as one line. */
  readonly unchanged: { readonly count: number; readonly line: string };
  readonly backlogSteps: number;
  readonly arrivedSteps: number;
  readonly note: string;
}

export interface MorningTimeAccounting {
  readonly repairMs: number;
  readonly driftMs: number;
  readonly flakyMs: number;
  readonly idleMs: number;
  readonly elapsedMs?: number;
  readonly trackedMs?: number;
  readonly overheadMs?: number;
  readonly note: string;
}

export interface MorningWatchFlaky {
  readonly counts: ReturnType<typeof summarizeFlakyCount>[];
}

const NEEDS_HUMAN = new Set(['broken', 'conflict', 'obsolete']);

function toEntry(e: DriftReportEntry): MorningDriftEntry {
  return {
    prId: e.prId,
    headCommit: e.headCommit,
    outcome: String(e.currentOutcome),
    description: e.description,
    causedByUpstreamCommit: e.changedAtCommit,
    conflictFiles: e.conflictFiles,
    reason: e.reason,
    method: e.method,
  };
}

/** Builds the drift section from drift outcomes recorded in a state directory's ledger. */
export function buildMorningDrift(records: readonly DriftOutcomeRecord[], counts: { backlogSteps: number; arrivedSteps: number }): MorningDriftSection | null {
  if (records.length === 0) return null;
  const groups = new Map<string, DriftOutcomeRecord[]>();
  for (const r of records) {
    const k = `${r.prId}\0${r.prHead}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const entries = [...groups.values()].map((recs) =>
    buildDriftEntry(
      {
        prId: recs[0].prId,
        baseCommit: recs[0].baseCommit,
        headCommit: recs[0].prHead,
        evidenceKind: recs[0].evidenceKind,
        sourceStateDir: '',
      },
      recs,
    ),
  );
  const needsHuman = entries.filter((e) => e.currentOutcome !== null && NEEDS_HUMAN.has(e.currentOutcome)).map(toEntry);
  const stillValid = entries.filter((e) => e.currentOutcome === 'still_valid').map(toEntry);
  const rest = entries.filter(
    (e) => !(e.currentOutcome !== null && (NEEDS_HUMAN.has(e.currentOutcome) || e.currentOutcome === 'still_valid')),
  );
  const byOutcome = new Map<string, number>();
  for (const e of rest) byOutcome.set(String(e.currentOutcome ?? 'unchanged'), (byOutcome.get(String(e.currentOutcome ?? 'unchanged')) ?? 0) + 1);
  const detail = [...byOutcome.entries()].map(([k, v]) => `${v} ${k.replaceAll('_', ' ')}`).join(', ');
  return {
    needsHuman,
    stillValid,
    unchanged: {
      count: rest.length,
      line: rest.length === 0 ? 'No other PRs.' : `${rest.length} PR(s) unchanged or undecided (${detail}).`,
    },
    backlogSteps: counts.backlogSteps,
    arrivedSteps: counts.arrivedSteps,
    note: 'Drift only reports. Nothing was merged, closed or marked ready because of it.',
  };
}

/** Reads drift outcomes and watch state for the Morning Report; absent data gives nulls, never inventions. */
export function loadMorningDriftAndTime(
  stateDir: string,
  elapsedMs?: number | null,
): {
  drift: MorningDriftSection | null;
  timeAccounting: MorningTimeAccounting | null;
  watchFlaky: MorningWatchFlaky | null;
} {
  const watch = readWatchState(stateDir);
  let drift: MorningDriftSection | null = null;
  const ledgerPath = path.join(stateDir, 'nightwatch-ledger.sqlite');
  if (fs.existsSync(ledgerPath)) {
    let ledger: NightwatchLedgerStore | null = null;
    try {
      ledger = new NightwatchLedgerStore(ledgerPath, { readOnly: true });
      drift = buildMorningDrift(ledger.listDriftOutcomes(), {
        backlogSteps: watch?.drift.backlogSteps ?? 0,
        arrivedSteps: watch?.drift.arrivedSteps ?? 0,
      });
    } catch {
      drift = null;
    } finally {
      ledger?.close();
    }
  }
  let timeAccounting: MorningTimeAccounting | null = null;
  if (watch) {
    const acct = watch.accounting as TimeAccounting;
    const trackedMs = acct.repairMs + acct.driftMs + acct.flakyMs + acct.idleMs;
    const validElapsed = typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs >= 0
      ? Math.round(elapsedMs)
      : undefined;
    const overheadMs = validElapsed !== undefined ? Math.max(0, validElapsed - trackedMs) : undefined;
    timeAccounting = {
      ...acct,
      ...(validElapsed !== undefined ? { elapsedMs: validElapsed, trackedMs, overheadMs } : {}),
      note:
        validElapsed !== undefined
          ? 'Overhead is elapsed time minus the tracked timers: controller work and restarts. Repair time includes Scout scans and SonarQube polling. Idle waiting is time spent waiting, not work.'
          : 'Idle waiting is time spent waiting, not work.',
    };
  }
  const flakyCounts = watch ? Object.values(watch.flaky as Record<string, FlakyCount>).map(summarizeFlakyCount) : [];
  return { drift, timeAccounting, watchFlaky: flakyCounts.length > 0 ? { counts: flakyCounts } : null };
}

export { WATCH_STATE_FILE };
