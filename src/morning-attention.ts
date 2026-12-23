/** The short list at the top of the Morning Report, derived from the same recorded data as the sections below it. */
import type { MorningReportData } from './morning-report.js';

export interface ReviewNote {
  readonly pr: number;
  readonly verdict: 'do_not_approve' | 'caution';
  readonly note: string;
  readonly reviewer: string;
  readonly reviewedAt: string;
}

export interface AttentionItem {
  readonly tone: 'stop' | 'look' | 'info';
  readonly title: string;
  readonly detail: string;
}

export interface MorningAttention {
  readonly headline: string;
  /** Length, restarts and spend. Empty when no shift was recorded. */
  readonly facts: string;
  readonly items: readonly AttentionItem[];
}

type Source = Pick<
  MorningReportData,
  'decisionQueue' | 'drift' | 'rejectedAttempts' | 'reviewNotes' | 'shiftSummary' | 'watchFlaky'
>;

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** Later notes come from people or audits after the shift, so they are validated and never inferred. */
export function parseReviewNotes(value: unknown): ReviewNote[] {
  if (!Array.isArray(value)) throw new TypeError('review notes must be a JSON array');
  return value.map((row: Partial<ReviewNote>) => {
    if (
      !Number.isInteger(row.pr) ||
      (row.verdict !== 'do_not_approve' && row.verdict !== 'caution') ||
      !row.note ||
      !row.reviewer ||
      !row.reviewedAt
    ) {
      throw new TypeError('each review note needs pr, verdict, note, reviewer and reviewedAt');
    }
    return { pr: row.pr as number, verdict: row.verdict, note: row.note, reviewer: row.reviewer, reviewedAt: row.reviewedAt };
  });
}

function draftItem(data: Source): AttentionItem | undefined {
  const cards = data.decisionQueue;
  if (cards.length === 0) return undefined;
  const ready = data.shiftSummary.counts.readyForApproval;
  const sonar = cards.filter((c) => c.sonarGate.status === 'passed' && c.sonarGate.commitBound).length;
  const untested = cards.filter((c) => c.publicTests.outcome === 'not_run').length;
  return {
    tone: ready > 0 ? 'look' : 'info',
    title: `${plural(cards.length, 'repair')} in the queue, ${ready} ready to approve`,
    detail: `SonarQube passed ${sonar} of ${cards.length} on the exact commit. No public test ran for ${untested} of ${cards.length}, so those stay in draft.`,
  };
}

function flakyItems(data: Source): AttentionItem[] {
  const bySuite = new Map<string, NonNullable<Source['watchFlaky']>['counts'][number][]>();
  for (const row of data.watchFlaky?.counts ?? []) bySuite.set(row.suite, [...(bySuite.get(row.suite) ?? []), row]);
  const items: AttentionItem[] = [];
  for (const [suite, rows] of bySuite) {
    const failing = rows.filter((r) => r.failures > 0);
    if (failing.length === 0) continue;
    const always = failing.every((r) => r.failures === r.runs && r.runs > 1);
    const list = rows.map((r) => `${r.tz} ${r.failures}/${r.runs}`).join(', ');
    items.push(
      always
        ? { tone: 'look', title: `${suite} fails every time in ${failing.map((r) => r.tz).join(', ')}`, detail: `Failures by timezone: ${list}. That is a repeatable timezone bug, not a flaky test.` }
        : { tone: 'look', title: `${suite} is flaky`, detail: `Failures by timezone: ${list}.` },
    );
  }
  return items;
}

function setupItem(data: Source): AttentionItem | undefined {
  const blocked = data.rejectedAttempts.filter((r) => r.category === 'setup_blocked');
  if (blocked.length === 0) return undefined;
  return {
    tone: 'look',
    title: `${plural(blocked.length, 'paid repair')} blocked by our own test setup`,
    detail: 'The public tests could not load a file that is missing from the clean checkout, on the original code as well. These patches were never judged.',
  };
}

function driftItem(data: Source): AttentionItem | undefined {
  const prs = new Set((data.drift?.needsHuman ?? []).map((row) => row.prId.replace(/^.*#/, '#')));
  if (prs.size === 0) return undefined;
  return {
    tone: 'look',
    title: `${plural(prs.size, 'earlier PR')} no longer ${prs.size === 1 ? 'fits' : 'fit'} upstream`,
    detail: `${[...prs].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).join(', ')} conflict with or were overtaken by newer Umami commits.`,
  };
}

function runFacts(summary: Source['shiftSummary']): string {
  if (!summary.isShift || !summary.shiftWindow.durationMs) return '';
  const minutes = Math.round(summary.shiftWindow.durationMs / 60_000);
  const { totalSettledUsd, totalCapUsd } = summary.spend;
  const cap = totalCapUsd === null ? '' : ` of a $${totalCapUsd.toFixed(2)} limit`;
  return [
    `Ran for ${Math.floor(minutes / 60)}h ${minutes % 60}m`,
    plural(summary.recoveries.controllerRestartCount ?? 0, 'restart'),
    `about $${totalSettledUsd.toFixed(2)}${cap} spent on AI`,
  ].join(' · ');
}

export function buildMorningAttention(data: Source): MorningAttention {
  const ready = data.shiftSummary.counts.readyForApproval;
  const notes = (data.reviewNotes ?? []).map((n): AttentionItem => ({
    tone: n.verdict === 'do_not_approve' ? 'stop' : 'look',
    title: n.verdict === 'do_not_approve' ? `Do not approve PR #${n.pr}` : `Check PR #${n.pr} before approving`,
    detail: `${n.note} (Added after the shift by ${n.reviewer}, ${n.reviewedAt}.)`,
  }));
  const items = [draftItem(data), ...notes, ...flakyItems(data), setupItem(data), driftItem(data)].filter(
    (item): item is AttentionItem => item !== undefined,
  );
  return {
    headline: ready > 0 ? `Good morning. ${plural(ready, 'repair')} ready for your decision.` : 'Good morning. Nothing is ready to merge, and here is why.',
    facts: runFacts(data.shiftSummary),
    items,
  };
}

/** One readable cause from a recorded failure. The full text stays available beside it. */
export function failureHeadline(reason: string): string {
  const text = reason.replace(/\s+/g, ' ').trim();
  const limit = /used all (\d+) model requests/.exec(text);
  if (limit) return `Tirion used all ${limit[1]} model requests before it finished.`;
  const errors = [...text.matchAll(/"error":"([^"]+)"/g)];
  if (/evidence verification failed/i.test(text) && errors.length > 0) return `The independent check rejected the patch: ${errors.at(-1)![1]}.`;
  return text.length > 220 ? `${text.slice(0, 217)}...` : text;
}
