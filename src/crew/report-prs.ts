import { classifySonarWait } from './honest.js';
import type { CrewMessage } from './messages.js';
import type { PrWait, TerminalDecision } from './roles/publisher.js';
import type { SonarGateRecord, SonarGateStore } from './sonar-gates.js';

export type PrOutcome = Extract<CrewMessage, { kind: 'pr_ready' | 'pr_blocked' }>;
type Verified = Extract<CrewMessage, { kind: 'verified' }>;
export const isPrOutcome = (message: CrewMessage): message is PrOutcome =>
  message.kind === 'pr_ready' || message.kind === 'pr_blocked';

export interface PublishedPr { readonly pr: number; readonly commit: string; readonly jobId: string }
export interface PrEvent { readonly at: string; readonly message: PrOutcome }

interface ReportPrInput {
  readonly published: readonly PublishedPr[];
  readonly outcomes: readonly PrEvent[];
  readonly waits: readonly PrWait[];
  readonly verified: readonly Verified[];
  readonly decisions: readonly TerminalDecision[];
}

function gateStatus({ pr, commit, sequence, result }: SonarGateRecord, decisions: readonly TerminalDecision[], ended: boolean) {
  if (result.status === 'passed' && (!result.commitBound || result.expectedHeadCommit !== commit ||
    result.analyzedCommitSha !== commit || result.pullRequestKey !== String(pr))) return 'unbound';
  const closed = ended || decisions.some((row) =>
    row.pr === pr && row.commit === commit && row.gateSequence === sequence && row.sonar === 'never_analysed');
  return classifySonarWait(result, closed);
}

function headline(outcome: PrOutcome | undefined, sonar: string, active: boolean, publicTests: string | undefined) {
  if (outcome?.kind === 'pr_blocked' && !outcome.reason.startsWith('sonar_')) {
    return { state: 'pr_blocked', reason: outcome.reason };
  }
  if (publicTests === 'not_run' || publicTests === 'fail') {
    return { state: 'pr_blocked', reason: `public tests ${publicTests}; not ready` };
  }
  if (sonar === 'failed') return { state: 'pr_blocked', reason: 'SonarQube gate failed' };
  if (sonar === 'passed') {
    if (outcome?.kind === 'pr_ready') {
      return { state: 'pr_ready', reason: outcome.draft ? 'ready for review, left as draft' : 'marked ready by Publisher' };
    }
    return { state: 'awaiting_publisher', reason: 'SonarQube passed; no recorded ready handoff yet' };
  }
  if (!active && outcome?.kind === 'pr_blocked') return { state: 'pr_blocked', reason: outcome.reason };
  return { state: 'awaiting_sonar', reason: 'No passing commit-bound gate recorded' };
}

export function reportPrs(input: ReportPrInput, gates: SonarGateStore) {
  const refs = [...input.outcomes.map((row) => row.message), ...input.published, ...input.waits.map((w) => ({ pr: w.pr, commit: w.message.commit }))];
  const groups = new Map<number, Set<string>>();
  for (const { pr, commit } of refs) {
    if (pr <= 0) continue;
    const commits = groups.get(pr) ?? new Set<string>();
    // If a recorded publication or active wait names the head, prefer it over historical handoffs.
    commits.delete(commit);
    commits.add(commit);
    groups.set(pr, commits);
  }
  return [...groups].map(([pr, commits]) => {
    const commit = [...commits].at(-1)!;
    const events = input.outcomes.filter((row) => row.message.pr === pr);
    const outcome = events.findLast((row) => row.message.commit === commit)?.message;
    const active = input.waits.some((wait) => wait.pr === pr && wait.message.commit === commit);
    const wait = input.waits.find((row) => row.pr === pr && row.message.commit === commit);
    const jobId = input.published.findLast((row) => row.pr === pr && row.commit === commit)?.jobId ?? outcome?.jobId;
    const tests = wait?.message ?? input.verified.findLast((message) => message.jobId === jobId && message.commit === commit);
    const latest = gates.latest(pr, commit);
    const ended = !active && outcome?.kind === 'pr_blocked' && outcome.reason === 'sonar_never_analysed';
    const sonar = latest ? gateStatus(latest, input.decisions, ended) : 'unrecorded';
    return {
      pr, commit, sonar, ...headline(outcome, sonar, active, tests?.publicTests.outcome),
      ...(tests ? { publicTests: tests.publicTests, additiveTests: tests.additiveTests } : {}),
      history: gates.historyForPr(pr).map((row) => ({
        commit: row.commit, sequence: row.sequence, at: row.result.checkedAt,
        sonar: gateStatus(row, input.decisions, ended && row.commit === commit && row.sequence === latest?.sequence),
        reason: row.result.reason,
      })),
      outcomes: events.map(({ at, message }) => ({
        at, commit: message.commit, kind: message.kind, outcomeId: message.outcomeId,
        reason: message.kind === 'pr_blocked' ? message.reason : message.draft ? 'ready for review, left as draft' : 'marked ready by Publisher',
      })),
    };
  });
}

export type CrewPrActivity = ReturnType<typeof reportPrs>[number];
