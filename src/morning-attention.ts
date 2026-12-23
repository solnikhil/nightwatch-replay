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
  /** Id of the report section that holds the evidence. */
  readonly anchor?: string;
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

const share = (n: number, total: number): string => (n === total && total > 1 ? `all ${total}` : `${n} of ${total}`);

function testsLine(untested: number, total: number): string {
  if (untested === 0) return 'Public tests ran for every one.';
  if (untested === total) return total === 1 ? 'No public tests ran on it, so it stays in draft.' : 'No public tests ran on any of them, so all stay in draft.';
  return `No public tests ran on ${untested} of them, so ${untested === 1 ? 'that one stays' : 'those stay'} in draft.`;
}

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
    detail: `SonarQube passed ${share(sonar, cards.length)} on the exact commit. ${testsLine(untested, cards.length)}`,
    anchor: 'queue',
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
        ? { tone: 'look', title: `${suite} fails every time in ${failing.map((r) => r.tz).join(', ')}`, detail: `Failures by timezone: ${list}. That is a repeatable timezone bug, not a flaky test.`, anchor: 'flaky' }
        : { tone: 'look', title: `${suite} is flaky`, detail: `Failures by timezone: ${list}.`, anchor: 'flaky' },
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
    anchor: 'failures',
  };
}

function driftItem(data: Source): AttentionItem | undefined {
  const prs = new Set((data.drift?.needsHuman ?? []).map((row) => row.prId.replace(/^.*#/, '#')));
  if (prs.size === 0) return undefined;
  return {
    tone: 'look',
    title: `${plural(prs.size, 'earlier PR')} no longer ${prs.size === 1 ? 'fits' : 'fit'} upstream`,
    detail: `${[...prs].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).join(', ')} conflict with or were overtaken by newer Umami commits.`,
    anchor: 'earlier-prs',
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

function headline(data: Source): string {
  const { readyForApproval: ready, needsReviewOrBlocked: blocked } = data.shiftSummary.counts;
  if (ready > 0) return `Good morning. ${plural(ready, 'repair')} ready for your decision.`;
  if (blocked === 0) return 'Good morning. Nothing is waiting for your approval.';
  return blocked === 1 ? 'Good morning. The one repair is not ready to approve.' : `Good morning. None of the ${blocked} repairs is ready to approve.`;
}

export function buildMorningAttention(data: Source): MorningAttention {
  const notes = (data.reviewNotes ?? []).map((n): AttentionItem => ({
    tone: n.verdict === 'do_not_approve' ? 'stop' : 'look',
    title: n.verdict === 'do_not_approve' ? `Do not approve PR #${n.pr}` : `Check PR #${n.pr} before approving`,
    detail: `${n.note} (Added after the shift by ${n.reviewer}, ${n.reviewedAt}.)`,
    ...(data.decisionQueue.some((c) => c.pr.prNumber === n.pr) ? { anchor: `pr-${n.pr}` } : {}),
  }));
  const items = [draftItem(data), ...notes, ...flakyItems(data), setupItem(data), driftItem(data)].filter(
    (item): item is AttentionItem => item !== undefined,
  );
  return {
    headline: headline(data),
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
