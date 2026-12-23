import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { CrewBudget } from '../src/crew/budget.js';
import { groupProblems } from '../src/crew/roles/reporter.js';
import { describeInterrupted, restartEvidence } from '../src/crew/restart-evidence.js';
import { readCrewSnapshot } from '../src/crew/recovery-snapshot.js';
import type { RunLogEvent } from '../src/crew/runlog.js';
import { buildMorningAttention, failureHeadline, parseReviewNotes } from '../src/morning-attention.js';
import type { MorningReportData } from '../src/morning-report.js';
import {
  captureRecoverySnapshot,
  renderRecoveryProofMarkdown,
  verifyPostRecoveryInvariants,
  type RecoverySnapshot,
} from '../src/recovery-proof.js';

const dirs: string[] = [];
const temp = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-truth-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => dirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

const event = (at: string, role: string, name: string, detail = '', jobId = '-'): RunLogEvent => ({ at, role, jobId, event: name, detail });

it('names the step a restart cut off and when the controller really came back', () => {
  const [first, second] = restartEvidence([
    event('2026-12-23T09:57:58.000+05:30', 'controller', 'start'),
    event('2026-12-23T10:00:00.000+05:30', 'watcher', 'step_start', 'Drift check at abc'),
    event('2026-12-23T11:34:19.000+05:30', 'controller', 'start'),
    event('2026-12-23T11:35:00.000+05:30', 'watcher', 'step_start', 'Drift check at abc'),
    event('2026-12-23T11:36:00.000+05:30', 'watcher', 'step_end', 'Drift check at abc (60000 ms): done'),
    event('2026-12-23T11:37:00.000+05:30', 'controller', 'start'),
  ]);
  expect(first).toEqual({
    restartedAt: '2026-12-23T06:04:19.000Z',
    interrupted: [{ role: 'watcher', jobId: '-', detail: 'Drift check at abc', startedAgain: true }],
  });
  expect(describeInterrupted(first!.interrupted)).toContain('was started again after the restart');
  expect(describeInterrupted(second!.interrupted)).toContain('unknown');
});

const snap = (over: Partial<RecoverySnapshot>): RecoverySnapshot => ({
  capturedAt: '2026-01-01T00:00:00.000Z', phase: 'post_recovery', stateDir: 'test', controllerPid: null,
  shiftRun: { shiftId: 's', budgetCapUsd: 1, resumeCount: 1 } as RecoverySnapshot['shiftRun'],
  omegaRuns: [], spendReservations: [], unsettledReservations: [], activeWorkerLeases: [], ledgerPrCandidates: [],
  openGitHubPrs: [], liveProcessTree: [], liveTirionPids: [], ...over,
});
const verify = (post: RecoverySnapshot) =>
  verifyPostRecoveryInvariants({
    mode: 'automated_taskkill',
    preKill: snap({ phase: 'pre_kill', shiftRun: { shiftId: 's', budgetCapUsd: 1, resumeCount: 0 } as RecoverySnapshot['shiftRun'] }),
    postKill: snap({ phase: 'post_kill' }),
    postRecovery: post,
  });

it('says NOT TESTED when a kill interrupted no recorded work', () => {
  const proof = verify(snap({}));
  expect(proof.invariants.find((i) => i.name === 'interrupted_run_recovered')).toMatchObject({ passed: true, notTested: true });
  expect(renderRecoveryProofMarkdown(proof)).toContain('| `interrupted_run_recovered` | **NOT TESTED** |');
});

it('fails the duplicate-PR and orphan checks when their source could not be read', async () => {
  const captured = await captureRecoverySnapshot({
    stateDir: temp(), phase: 'post_recovery', githubPublishRepo: 'solnikhil/umami',
    openPrsLoader: () => { throw new Error('503'); },
    liveTirionInspector: () => { throw new Error('tasklist failed'); },
    processTreeInspector: () => [],
  });
  expect(captured.unavailableChecks).toEqual(['github_prs', 'tirion_processes']);
  const failed = verify(captured).invariants.filter((i) => !i.passed).map((i) => i.name);
  expect(failed).toEqual(expect.arrayContaining(['no_duplicate_prs', 'no_orphan_processes']));
});

it('charges a torn reservation the same way in the proof as in the live budget', async () => {
  const dir = temp();
  const file = path.join(dir, 'budget.jsonl');
  const budget = new CrewBudget(file, { nightCapUsd: 8, perJobCapUsd: 0.35, startedAtMs: 0, durationMs: 1000, now: () => 500 });
  expect(budget.reserve('job', 1).ok).toBe(true);
  fs.appendFileSync(file, '{"t":"reserve","id":"cut');
  fs.writeFileSync(path.join(dir, 'crew-run.json'), JSON.stringify({ runId: 'r', startedAtMs: 0, deadlineMs: 1, resumeCount: 0, status: 'running' }));
  const rows = (await readCrewSnapshot(dir))!.spendReservations;
  expect(rows.reduce((sum, r) => sum + (r.settledUsd ?? r.reservedUsd), 0)).toBeCloseTo(budget.committedUsd());
});

type Source = Parameters<typeof buildMorningAttention>[0];
const source = (over: Partial<Source>): Source => ({
  decisionQueue: [], rejectedAttempts: [],
  shiftSummary: { counts: { readyForApproval: 0, needsReviewOrBlocked: 4 } } as MorningReportData['shiftSummary'], ...over,
});
const count = (suite: string, tz: string, failures: number, runs: number) =>
  ({ suite, tz, failures, runs }) as NonNullable<Source['watchFlaky']>['counts'][number];

it('leads with what needs a person, and tells a timezone bug from a flaky test', () => {
  const { headline, items } = buildMorningAttention(source({
    watchFlaky: { counts: [
      count('date.test.ts', 'UTC', 0, 100), count('date.test.ts', 'Asia/Kolkata', 100, 100),
      count('tracker.test.ts', 'UTC', 11, 105), count('ok.test.ts', 'UTC', 0, 100),
    ] },
    rejectedAttempts: [{ category: 'setup_blocked' }] as unknown as Source['rejectedAttempts'],
    reviewNotes: parseReviewNotes([{ pr: 50, verdict: 'do_not_approve', note: 'May drop events.', reviewer: 'an audit', reviewedAt: '2026-12-23' }]),
  }));
  expect(headline).toBe('Good morning. None of the 4 repairs is ready to approve.');
  expect(items.map((i) => i.title)).toEqual([
    'Do not approve PR #50', 'date.test.ts fails every time in Asia/Kolkata', 'tracker.test.ts is flaky',
    '1 paid repair blocked by our own test setup',
  ]);
  expect(items[0]!.detail).toContain('Added after the shift by an audit');
});

it('rejects review notes with no named reviewer', () => {
  expect(() => parseReviewNotes([{ pr: 1, verdict: 'caution', note: 'x', reviewedAt: '2026-12-23' }])).toThrow(/reviewer/);
  expect(() => parseReviewNotes({})).toThrow(/array/);
});

it('shortens tool transcripts to a cause and folds repeated drift alarms', () => {
  expect(failureHeadline('tool: grep ... Tirion used all 12 model requests available')).toBe('Tirion used all 12 model requests before it finished.');
  expect(failureHeadline('Independent evidence verification failed: {"error":"not repaired"}')).toContain('not repaired');
  const target = (sha: string) => `drift:${JSON.stringify(['solnikhil/umami#17', 'head', sha])}`;
  expect(groupProblems([
    { kind: 'drift_alarm', target: target('a'), reason: 'conflict at a' },
    { kind: 'drift_alarm', target: target('b'), reason: 'conflict at b' },
  ])).toEqual([{ kind: 'drift_alarm', target: 'PR #17', headline: '2 alarms, latest: conflict at b', reasons: ['conflict at a', 'conflict at b'] }]);
});
