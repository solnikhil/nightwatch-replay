import type { DriftOutcome, DriftOutcomeRecord, EvidenceKind } from './types.js';
import type { SonarWaitOutcome } from './crew/honest.js';

type GateObservation = { readonly status: SonarWaitOutcome; readonly reason: string };

export interface DriftReportSubject {
  readonly prId: string;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly evidenceKind: EvidenceKind | null;
  readonly sonarGate?: GateObservation;
  readonly sourceStateDir: string;
}

export interface DriftSkippedSubject {
  readonly prId: string | null;
  readonly sourceStateDir: string;
  readonly reason: string;
}

export interface DriftReportEntry {
  readonly prId: string;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly sourceStateDir: string;
  readonly evidenceKind: EvidenceKind | null;
  readonly sonarGate?: GateObservation;
  /** Effective outcome; `null` means nothing has changed since the original receipt. */
  readonly currentOutcome: DriftOutcome | 'not_checked' | null;
  readonly description: string;
  readonly lastCheckedCommit: string | null;
  /** Upstream commit where the current outcome first appeared (null when unchanged since receipt). */
  readonly changedAtCommit: string | null;
  readonly conflictFiles: readonly string[];
  readonly reason: string | null;
  readonly counts: {
    readonly total: number;
    /** Checks where something was executed (evidence, a function benchmark or public tests). */
    readonly ran: number;
    /** Decided by comparing text only; nothing was executed. */
    readonly textComparisonOnly: number;
    readonly carriedForward: number;
    readonly notRun: number;
  };
  /** How the latest real (not carried forward) outcome was decided. */
  readonly method: string | null;
  /** Public test files that ran for the latest real outcome; empty means no public tests ran. */
  readonly publicTestFilesRan: readonly string[];
  readonly lastRealCheckCommit: string | null;
  readonly lastRealCheckAtBase: boolean;
  readonly claimsBehavioralReplay: boolean;
}

export interface DriftReport {
  readonly generatedAt: string;
  readonly upstreamRef: string;
  readonly upstreamHead: string | null;
  readonly stepsProcessedThisRun: number;
  readonly entries: readonly DriftReportEntry[];
  readonly skipped: readonly DriftSkippedSubject[];
  readonly totals: {
    readonly ran: number;
    readonly textComparisonOnly: number;
    readonly carriedForward: number;
    readonly notRun: number;
  };
  readonly notice: string;
}

export const CARRIED_FORWARD_NOTICE =
  'Carried-forward steps ran nothing: no evidence and no tests were executed for them. They only record that none of the files the PR changes (and, for settled inconclusive results, no dependency manifest) differ since the last real check.';

function effective(rec: DriftOutcomeRecord): DriftOutcome | null {
  return rec.outcome === 'carried_forward' ? rec.carriedFromOutcome : rec.outcome;
}

function short(commit: string | null): string {
  return commit ? commit.slice(0, 12) : 'none';
}

function describe(entry: {
  outcome: DriftOutcome | 'not_checked' | null;
  kind: EvidenceKind | null;
  last: DriftOutcomeRecord | null;
  atBase: boolean;
}): string {
  const { outcome, kind, last } = entry;
  const recheck = kind === 'static_recheck' ? ' (static recheck of frozen evidence, not a behavioral replay)' : '';
  if (outcome === 'not_checked') return 'not checked yet: no upstream commit has been processed for this PR';
  if (outcome === null) {
    return entry.atBase
      ? 'unchanged since the original receipt; nothing has been run against any upstream commit, the last real check was at the PR base'
      : 'unchanged since the original receipt';
  }
  const base = `${outcome}${recheck}`;
  if (last && last.outcome === 'carried_forward') {
    return `${base}; carried forward from ${short(last.carriedFromCommit)}, nothing was run for the latest step${
      entry.atBase ? ' and that last real check was at the PR base' : ''
    }`;
  }
  return base;
}

export function buildDriftEntry(subject: DriftReportSubject, records: readonly DriftOutcomeRecord[]): DriftReportEntry {
  const last = records.length > 0 ? records[records.length - 1] : null;
  const counts = {
    total: records.length,
    ran: records.filter((r) => r.executed).length,
    textComparisonOnly: records.filter((r) => !r.executed && r.detail.method === 'text_comparison').length,
    carriedForward: records.filter((r) => r.outcome === 'carried_forward').length,
    notRun: records.filter((r) => !r.executed && r.outcome !== 'carried_forward').length,
  };
  const lastReal = [...records].reverse().find((r) => r.outcome !== 'carried_forward') ?? null;
  const lastRan = lastReal?.detail.publicTestFilesRan;
  let currentOutcome: DriftReportEntry['currentOutcome'] = 'not_checked';
  let changedAtCommit: string | null = null;
  if (last) {
    currentOutcome = effective(last);
    let i = records.length - 1;
    while (i > 0 && effective(records[i - 1]) === currentOutcome) i -= 1;
    changedAtCommit = currentOutcome === null && i === 0 ? null : records[i].upstreamCommit;
  }
  const lastRealCheckCommit = last
    ? last.outcome === 'carried_forward'
      ? (last.carriedFromCommit ?? subject.baseCommit)
      : last.upstreamCommit
    : null;
  const lastRealCheckAtBase = last
    ? last.outcome === 'carried_forward' && (last.carriedFromCommit ?? subject.baseCommit) === subject.baseCommit
    : false;
  const reasonRec = last && last.outcome !== 'carried_forward' ? last : [...records].reverse().find((r) => r.outcome === currentOutcome) ?? last;
  return {
    prId: subject.prId,
    baseCommit: subject.baseCommit,
    headCommit: subject.headCommit,
    sourceStateDir: subject.sourceStateDir,
    evidenceKind: subject.evidenceKind,
    ...(subject.sonarGate ? { sonarGate: subject.sonarGate } : {}),
    currentOutcome,
    description: describe({ outcome: currentOutcome, kind: subject.evidenceKind, last, atBase: lastRealCheckAtBase }),
    lastCheckedCommit: last ? last.upstreamCommit : null,
    changedAtCommit,
    conflictFiles: currentOutcome === 'conflict' && reasonRec ? reasonRec.conflictFiles : [],
    reason: reasonRec?.reason ?? null,
    counts,
    method: typeof lastReal?.detail.method === 'string' ? lastReal.detail.method : null,
    publicTestFilesRan: Array.isArray(lastRan) ? lastRan.map(String) : [],
    lastRealCheckCommit,
    lastRealCheckAtBase,
    claimsBehavioralReplay: records.some((r) => r.claimsBehavioralReplay),
  };
}

export function buildDriftReport(params: {
  readonly upstreamRef: string;
  readonly upstreamHead: string | null;
  readonly stepsProcessedThisRun: number;
  readonly subjects: readonly DriftReportSubject[];
  readonly recordsFor: (prId: string, headCommit: string) => readonly DriftOutcomeRecord[];
  readonly skipped: readonly DriftSkippedSubject[];
  readonly now?: Date;
}): DriftReport {
  const entries = params.subjects.map((s) => buildDriftEntry(s, params.recordsFor(s.prId, s.headCommit)));
  return {
    generatedAt: (params.now ?? new Date()).toISOString(),
    upstreamRef: params.upstreamRef,
    upstreamHead: params.upstreamHead,
    stepsProcessedThisRun: params.stepsProcessedThisRun,
    entries,
    skipped: params.skipped,
    totals: {
      ran: entries.reduce((n, e) => n + e.counts.ran, 0),
      textComparisonOnly: entries.reduce((n, e) => n + e.counts.textComparisonOnly, 0),
      carriedForward: entries.reduce((n, e) => n + e.counts.carriedForward, 0),
      notRun: entries.reduce((n, e) => n + e.counts.notRun, 0),
    },
    notice: CARRIED_FORWARD_NOTICE,
  };
}

export function renderDriftReportMarkdown(report: DriftReport): string {
  const out: string[] = [];
  out.push('# Nightwatch drift report', '');
  out.push(`Generated ${report.generatedAt}. Upstream \`${report.upstreamRef}\` at \`${short(report.upstreamHead)}\`.`);
  out.push(`Upstream steps processed in this run: ${report.stepsProcessedThisRun}.`, '');
  out.push(`> ${report.notice}`, '');
  out.push(
    `Executed: ${report.totals.ran}. Text comparison only (nothing executed): ${report.totals.textComparisonOnly}. Carried forward (ran nothing): ${report.totals.carriedForward}. Decided without executing anything (text comparison, conflict or inconclusive): ${report.totals.notRun}.`,
    '',
  );
  out.push('## Pull requests', '');
  if (report.entries.length === 0) out.push('No usable subjects.', '');
  for (const e of report.entries) {
    out.push(`### ${e.prId}`, '');
    out.push(`- Outcome: ${e.description}`);
    if (e.sonarGate) out.push(`- SonarQube (PR head only): ${e.sonarGate.status}: ${e.sonarGate.reason}`);
    out.push(`- Head \`${short(e.headCommit)}\`, base \`${short(e.baseCommit)}\`, evidence kind ${e.evidenceKind ?? 'unknown'}, from \`${e.sourceStateDir}\``);
    out.push(`- Last upstream commit processed: \`${short(e.lastCheckedCommit)}\``);
    if (e.currentOutcome !== null && e.currentOutcome !== 'not_checked') {
      out.push(`- Current outcome first appeared at upstream commit \`${short(e.changedAtCommit)}\``);
    }
    out.push(
      `- Last real check: \`${short(e.lastRealCheckCommit)}\`${e.lastRealCheckAtBase ? ' (the PR base: no upstream commit has been executed against)' : ''}`,
    );
    out.push(
      `- Checks: ${e.counts.total} total, ${e.counts.ran} executed, ${e.counts.textComparisonOnly} text comparison only, ${e.counts.carriedForward} carried forward (ran nothing), ${e.counts.notRun} decided without executing anything`,
    );
    out.push(`- Method: ${e.method ?? 'none recorded'}`);
    out.push(
      e.publicTestFilesRan.length > 0
        ? `- Public tests ran: ${e.publicTestFilesRan.map((f) => `\`${f}\``).join(', ')}`
        : '- No public tests ran',
    );
    if (e.conflictFiles.length > 0) out.push(`- Conflict files: ${e.conflictFiles.map((f) => `\`${f}\``).join(', ')}`);
    if (e.reason) out.push(`- Reason: ${e.reason}`);
    if (e.evidenceKind === 'static_recheck') {
      out.push('- Static recheck: the frozen evidence is a static check; no behavioral replay is claimed.');
    }
    out.push('');
  }
  out.push('## Skipped subjects', '');
  if (report.skipped.length === 0) out.push('None.', '');
  for (const s of report.skipped) {
    out.push(`- ${s.prId ?? '(no PR id)'} from \`${s.sourceStateDir}\`: ${s.reason}`);
  }
  out.push('');
  return out.join('\n');
}
