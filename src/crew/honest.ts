/**
 * Honest records. One place that decides what counts as pass, fail, not_run and never_analysed, so the Verifier,
 * Publisher, Reporter and the old report code cannot each invent their own rounding.
 */
import type { TestOutcome, TestRun } from './messages.js';

/** Exit code reported when nothing was run. Never 0: a run that did not happen is not a success. */
export const NOT_RUN_EXIT_CODE = 125;

export const notRun = (reason: string): TestRun => ({ outcome: 'not_run', reason });

/** Output strings the old core stored when nothing ran; read back as not_run, never rewritten. */
const LEGACY_NOT_RUN = [/^No test files specified\.?$/i, /^No matching test files present at commit\.?$/i];

export function isLegacyNotRunSummary(summary: string | undefined): boolean {
  const text = (summary ?? '').trim();
  return LEGACY_NOT_RUN.some((re) => re.test(text));
}

/** Environment problems: the check itself could not be carried out, which says nothing about the candidate. */
const ENVIRONMENT_FAILURE =
  /spawn error|timed out after|\[nightwatch\] command timed out|Vitest CLI not available|ENOENT|EPERM|EACCES/i;
const NO_TESTS = /no test files found|no tests found|no test suite found/i;
/** Vitest's own summary line, e.g. "      Tests  1 failed | 2 passed (3)". Anchored so test output cannot pose as it. */
const SUMMARY = /^[ \t]*(Test Files|Tests)[ \t]+(\d+ [a-z]+(?: \| \d+ [a-z]+)*)[ \t]*\(\d+\)/gm;

function reportedCounts(text: string): { failed: number; passed: number } {
  const lines: Record<string, string> = {};
  for (const match of text.matchAll(SUMMARY)) lines[match[1]!] = match[2]!; // the last summary wins
  const count = (line: string, word: string) => Number(new RegExp(`(\\d+) ${word}`).exec(lines[line] ?? '')?.[1] ?? 0);
  return { failed: count('Tests', 'failed'), passed: count('Tests', 'passed') };
}

/** Classifies one vitest invocation. exit 0 with no collected test is not_run, never pass. */
export function classifyVitestRun(run: { exitCode: number; output: string }): TestRun {
  const text = run.output ?? '';
  // Test results first: a failed or passing test that merely prints ENOENT is still a result.
  const { failed, passed } = reportedCounts(text);
  if (failed > 0) return { outcome: 'fail' };
  if (passed > 0) return run.exitCode === 0 ? { outcome: 'pass' } : { outcome: 'fail' };
  if (ENVIRONMENT_FAILURE.test(text) || run.exitCode === -1 || run.exitCode === 127) {
    return notRun(`test environment problem (exit ${run.exitCode}): ${text.trim().slice(-160)}`);
  }
  if (NO_TESTS.test(text)) return notRun('vitest found no tests to run');
  if (run.exitCode === 0) return notRun('vitest exited 0 but reported no passing tests');
  return { outcome: 'fail' };
}

/** Outcome of a stored check. New rows carry `outcome`; old rows are read from their boolean and summary. */
export function outcomeOfStored(row: {
  readonly outcome?: TestOutcome | undefined;
  readonly passed: boolean;
  readonly summary?: string | undefined;
}): TestOutcome {
  if (row.outcome) return row.outcome;
  if (isLegacyNotRunSummary(row.summary)) return 'not_run';
  return row.passed ? 'pass' : 'fail';
}

/** The public-test outcome of a replay check, old or new. */
export function publicOutcome(check: {
  readonly publicTestsOutcome?: TestOutcome | undefined;
  readonly publicTestsPassed: boolean;
  readonly publicTestsSummary?: string | undefined;
}): TestOutcome {
  return outcomeOfStored({
    outcome: check.publicTestsOutcome,
    passed: check.publicTestsPassed,
    summary: check.publicTestsSummary,
  });
}

export type ReceiptOutcome = TestOutcome | 'unknown';

/**
 * The public-test outcome of a stored receipt. Old receipts only had the boolean, which said "passed" when nothing
 * ran, so an old `true` is read from the matching replay row's summary, and is `unknown` without one.
 */
export function receiptPublicOutcome(
  receipt: {
    readonly headPublicTestsOutcome?: TestOutcome | undefined;
    readonly headPublicTestsPassed: boolean;
    readonly headCommit?: string;
  },
  replay?: { readonly head: Parameters<typeof publicOutcome>[0] & { readonly commit: string } } | null,
): ReceiptOutcome {
  if (receipt.headPublicTestsOutcome) return receipt.headPublicTestsOutcome;
  if (replay && replay.head.commit === receipt.headCommit) return publicOutcome(replay.head);
  return receipt.headPublicTestsPassed ? 'unknown' : 'fail';
}

/** The additive-test outcome of a replay check, old or new. `additiveTestsRun` empty means none to run. */
export function additiveOutcome(check: {
  readonly additiveTestsOutcome?: TestOutcome | undefined;
  readonly additiveTestsPassed: boolean;
  readonly additiveTestsRun: readonly string[];
}): TestOutcome {
  if (check.additiveTestsOutcome) return check.additiveTestsOutcome;
  if (check.additiveTestsRun.length === 0 && check.additiveTestsPassed) return 'not_run';
  return check.additiveTestsPassed ? 'pass' : 'fail';
}

/** Any fail rejects. not_run alone never rejects. */
export const rejects = (...outcomes: readonly TestOutcome[]): boolean => outcomes.includes('fail');

/** Strict combination: pass only when every part passed. */
export function combineOutcomes(outcomes: readonly TestOutcome[]): TestOutcome {
  if (outcomes.includes('fail')) return 'fail';
  if (outcomes.length === 0 || outcomes.includes('not_run')) return 'not_run';
  return 'pass';
}

const WORDS: Record<ReceiptOutcome, string> = {
  pass: 'pass',
  fail: 'fail',
  not_run: 'not run',
  unknown: 'unknown (old receipt)',
};

/** Lowercase words for sentences: "pass", "fail" or "not run". */
export const outcomeWord = (outcome: ReceiptOutcome): string => WORDS[outcome];

/** Uppercase badge text for tables: "PASS", "FAIL" or "NOT RUN". */
export const outcomeBadge = (outcome: ReceiptOutcome): string => WORDS[outcome].toUpperCase();

export const outcomeBadgeClass = (outcome: ReceiptOutcome): string =>
  outcome === 'pass' ? 'badge-pass' : outcome === 'fail' ? 'badge-fail' : 'badge-warn';

/**
 * Browser-side expression (for the `r` replay object in the report pages) that prints PASS, FAIL or NOT RUN for the
 * head public tests, reading old rows by their stored summary. Kept as a string so the pages need no import.
 */
export const CLIENT_PUBLIC_WORD =
  "((r.head.publicTestsOutcome === 'not_run' || String(r.head.publicTestsSummary || '').indexOf('No test files specified') === 0 || String(r.head.publicTestsSummary || '').indexOf('No matching test files') === 0) ? 'NOT RUN' : (r.head.publicTestsPassed ? 'PASS' : 'FAIL'))";

/** "public tests: not run (reason)" style line for receipts, PR bodies and reports. */
export function describeRun(label: string, run: TestRun): string {
  return `${label}: ${outcomeWord(run.outcome)}${run.reason ? ` (${run.reason})` : ''}`;
}

export type SonarWaitOutcome = 'passed' | 'failed' | 'pending' | 'never_analysed';

/**
 * Turns a gate result plus "has the bounded wait ended" into one of four words. Sonar PR entries that were never
 * analysed come back with no gate status, no analysed commit and no analysis date, and the GitHub check stays queued;
 * those are `never_analysed` once the wait is over, and `pending` only while it is still open.
 */
export function classifySonarWait(
  result: {
    readonly status: string;
    readonly commitBound?: boolean;
    readonly qualityGateStatus?: string | null;
    readonly analyzedCommitSha?: string | null;
    readonly analysisDate?: string | null;
  },
  waitEnded: boolean,
): SonarWaitOutcome {
  if (result.status === 'passed') return 'passed';
  if (result.status === 'failed') return 'failed';
  const nothingAnalysed =
    !result.analysisDate &&
    !result.analyzedCommitSha &&
    (!result.qualityGateStatus || result.qualityGateStatus === 'NONE');
  if (!waitEnded) return 'pending';
  return nothingAnalysed ? 'never_analysed' : 'pending';
}
