import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { CrewBudget } from '../src/crew/budget.js';
import { CrewJournal } from '../src/crew/journal.js';
import { PauseStore, ServiceLimitError } from '../src/crew/limits.js';
import { CrewMailbox } from '../src/crew/mailbox.js';
import { WaitStore } from '../src/crew/roles/publisher.js';
import { crewReportPaths, writeCrewReports } from '../src/crew/roles/reporter.js';
import { RunLog } from '../src/crew/runlog.js';
import { SonarGateStore } from '../src/crew/sonar-gates.js';
import type { SonarGateResult } from '../src/types.js';
import { emptyWatchState, writeWatchState } from '../src/watch-shift.js';
import { finding } from './crew-fakes.js';

const commit = 'a'.repeat(40);
const oldCommit = 'b'.repeat(40);
const runId = 'reporter-test';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-crew-reporter-'));
  dirs.push(dir);
  return dir;
}

function gate(pr: number, status: 'unavailable' | 'passed', sha: string, seconds: number): SonarGateResult {
  const passed = status === 'passed';
  return {
    status, expectedHeadCommit: sha, pullRequestKey: String(pr), graphAvailable: passed, commitBound: passed,
    analyzedCommitSha: passed ? sha : null, hostUrl: null, projectKey: null,
    qualityGateStatus: passed ? 'OK' : 'NONE', reason: passed ? 'exact commit passed' : 'no analysis recorded',
    recommendedPrState: passed ? 'ready' : 'draft', checkedAt: new Date(seconds * 1000).toISOString(),
  };
}

it('reports problems first, shows latest PR state over history, and never borrows a pass from another commit', async () => {
  const stateDir = temp();
  const file = (name: string) => path.join(stateDir, name);
  const mailbox = await CrewMailbox.open(file('mailbox.json'), runId);
  const journal = CrewJournal.open(file('journal.json'));
  const budget = new CrewBudget(file('budget.jsonl'), { nightCapUsd: 1, perJobCapUsd: 0.5, startedAtMs: 0, durationMs: 1000 });
  const pauses = new PauseStore(stateDir);
  pauses.pause(new ServiceLimitError('claude', 500, 'provider cap'), 100);
  const waits = new WaitStore(file('sonar-waits.json'));
  const gates = new SonarGateStore(stateDir);
  const first = { jobId: 'refreshed', attempt: 1, commit };
  const second = { jobId: 'blocked', attempt: 1, commit };
  const third = { jobId: 'no-tests', attempt: 1, commit };
  await mailbox.send('scout', 'fixer', { kind: 'fix_job', jobId: first.jobId, attempt: 1, finding: { ...finding }, repoBase: oldCommit, budgetUsd: 0.5 }, 'queued from scout ranking');
  await journal.step(first.jobId, 'job', () => ({ json: JSON.stringify({ finding, repoBase: oldCommit, runId }) }));
  await mailbox.send('verifier', 'fixer', { ...first, kind: 'retry_job', attempt: 2, budgetUsd: 0.25, reason: 'wrong behavior' }, 'recorded rejection <details>');
  await mailbox.send('controller', 'reporter', { ...first, kind: 'needs_human', reason: 'inspect <not-html>' });
  await mailbox.send('fixer', 'reporter', { ...second, kind: 'fix_failed', reason: 'no candidate' });
  await mailbox.send('watcher', 'reporter', { ...second, kind: 'needs_human', reason: 'drift: obsolete' });
  await mailbox.send('publisher', 'reporter', { ...first, kind: 'pr_blocked', pr: 7, outcomeId: 'initial', reason: 'sonar_never_analysed' });
  await mailbox.send('publisher', 'watcher', { ...first, kind: 'pr_ready', pr: 7, draft: true, outcomeId: 'recheck' });
  await mailbox.send('publisher', 'reporter', { ...second, kind: 'pr_blocked', pr: 8, reason: 'sonar_never_analysed' });
  await mailbox.send('verifier', 'publisher', {
    ...third, kind: 'verified', evidence: {}, publicTests: { outcome: 'not_run', reason: 'no tests collected' },
    additiveTests: { outcome: 'not_run', reason: 'none added' },
  });
  await mailbox.send('publisher', 'reporter', { ...third, kind: 'pr_blocked', pr: 9, reason: 'public tests not_run; left as draft' });
  const initialGate = gates.append(7, commit, gate(7, 'unavailable', commit, 1));
  await journal.step(first.jobId, 'sonar-decision:initial', () => ({ json: JSON.stringify({
    pr: 7, commit, sonar: 'never_analysed', gateSequence: initialGate.sequence,
  }) }));
  gates.append(7, commit, gate(7, 'passed', commit, 2));
  gates.append(8, commit, gate(8, 'unavailable', commit, 1));
  gates.append(8, oldCommit, gate(8, 'passed', oldCommit, 3));
  gates.append(9, commit, gate(9, 'passed', commit, 4));
  await mailbox.send('publisher', 'reporter', { kind: 'pr_blocked', jobId: 'rechecked', attempt: 1, commit, pr: 10, reason: 'sonar_never_analysed' });
  gates.append(10, commit, gate(10, 'passed', commit, 5));
  await mailbox.send('publisher', 'reporter', { kind: 'pr_blocked', jobId: 'wrong-head', attempt: 1, commit, pr: 11, reason: 'sonar_never_analysed' });
  gates.append(11, commit, { ...gate(11, 'passed', commit, 6), analyzedCommitSha: oldCommit });

  await writeCrewReports({ stateDir, runId, startedAtMs: 0, deadlineMs: 1000, ended: 'idle_done', capUsd: 1, mailbox, journal, budget, pauses, waits });
  const paths = crewReportPaths(stateDir);
  const html = fs.readFileSync(paths.morningHtmlPath, 'utf8');
  const { crewActivity } = JSON.parse(fs.readFileSync(paths.morningJsonPath, 'utf8'));
  expect(html.indexOf('Problems first')).toBeLessThan(html.indexOf('Pull requests — latest recorded state'));
  expect(html).toContain('inspect &lt;not-html&gt;');
  expect(html).not.toContain('<not-html>');
  expect(crewActivity.problems).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'needs_human' }), expect.objectContaining({ kind: 'fix_failed' }),
    expect.objectContaining({ kind: 'drift_alarm' }), expect.objectContaining({ target: 'PR #8', kind: 'pr_blocked' }),
  ]));
  expect(crewActivity.problems).not.toContainEqual(expect.objectContaining({ target: 'PR #7' }));
  expect(crewActivity.prs).toMatchObject([
    { pr: 7, state: 'pr_ready', sonar: 'passed', history: [{ sonar: 'never_analysed' }, { sonar: 'passed' }], outcomes: [{ kind: 'pr_blocked' }, { kind: 'pr_ready' }] },
    { pr: 8, state: 'pr_blocked', sonar: 'never_analysed', history: [{ commit }, { commit: oldCommit, sonar: 'passed' }] },
    { pr: 9, state: 'pr_blocked', sonar: 'passed', publicTests: { outcome: 'not_run' } },
    { pr: 10, state: 'awaiting_publisher', sonar: 'passed' },
    { pr: 11, state: 'pr_blocked', sonar: 'unbound' },
  ]);
  expect(crewActivity.jobs[0]).toMatchObject({ title: finding.title, handoffs: [
    { from: 'scout', to: 'fixer', why: 'queued from scout ranking' }, { kind: 'retry_job', detail: 'wrong behavior' },
    { kind: 'needs_human' }, { kind: 'pr_blocked' }, { kind: 'pr_ready' },
  ] });
  expect(crewActivity.pauses).toMatchObject([{ service: 'claude', reason: 'provider cap' }]);
});

it('classifies unfinished work, unsettled spend, a deadline overrun, and no verified fix as problems', async () => {
  const stateDir = temp();
  const file = (name: string) => path.join(stateDir, name);
  const mailbox = await CrewMailbox.open(file('mailbox.json'), runId);
  const journal = CrewJournal.open(file('journal.json'));
  const budget = new CrewBudget(file('budget.jsonl'), { nightCapUsd: 2, perJobCapUsd: 1, startedAtMs: 0, durationMs: 1000, now: () => 500 });
  const log = new RunLog(file('runs'), runId);
  await mailbox.send('scout', 'fixer', { kind: 'fix_job', jobId: 'cut-off', attempt: 1, finding: { ...finding }, repoBase: oldCommit, budgetUsd: 1 });
  await mailbox.claimNext('fixer');
  expect(budget.reserve('cut-off', 1).ok).toBe(true);
  log.write('fixer', 'cut-off', 'step_start', 'fix_job');
  for (const jobId of ['one', 'two', 'three', 'four', 'five', 'six', 'seven']) {
    await journal.step(jobId, 'job', () => ({ json: JSON.stringify({ finding, repoBase: oldCommit, runId }) }));
  }
  log.write('watcher', '-', 'handoff', 'watcher -> scout: tick because schedule');
  log.write('watcher', 'with-pr', 'recheck', 'PR #7 asked about SonarQube again');
  const watch = emptyWatchState(runId, 0);
  writeWatchState(stateDir, { ...watch, accounting: { repairMs: 120, driftMs: 30, flakyMs: 20, idleMs: 830 },
    doneRounds: ['round-1'], drift: { ...watch.drift, fetches: 1, backlogSteps: 1 } });
  await writeCrewReports({ stateDir, runId, startedAtMs: 0, deadlineMs: 1000, endedAtMs: 1900, ended: 'deadline',
    capUsd: 2, mailbox, journal, budget, pauses: new PauseStore(stateDir), waits: new WaitStore(file('sonar-waits.json')) });
  const paths = crewReportPaths(stateDir);
  const { crewActivity } = JSON.parse(fs.readFileSync(paths.morningJsonPath, 'utf8'));
  expect(crewActivity.problems.filter((p: { kind: string }) => p.kind === 'unfinished_job')).toHaveLength(8);
  const markdown = fs.readFileSync(paths.reportPath, 'utf8');
  expect(markdown).toContain('unfinished_job cut-off: last step: fixer: fix_job (no recorded completion)');
  expect(markdown).toContain('unsettled_spend budget: 1 unsettled reservations ($1.00');
  expect(markdown).toContain('deadline_overrun run: stopped 900 ms after deadline');
  expect(markdown).toContain('no_fix_completed run: no fix passed verification');
  expect(markdown).toContain('Repair 120 ms (incl. Scout scans and SonarQube polling); drift 30 ms; flaky 20 ms; idle 830 ms.');
  expect(markdown).toContain('1 Scout refreshes, 1 SonarQube rechecks, 1 flaky rounds');
});

it('exports the crew CLI run log, summary and both reports with home paths and tokens redacted', async () => {
  const stateDir = temp();
  const runsDir = temp();
  const secret = ['ghp_', 'A'.repeat(30)].join('');
  const reason = `fixture path /home/fixture-user/project and token ${secret}`;
  const box = await CrewMailbox.open(path.join(stateDir, 'mailbox.json'), runId);
  await box.send('controller', 'reporter', { kind: 'needs_human', jobId: 'fixture', attempt: 1, reason });
  new RunLog(path.join(stateDir, 'runs'), runId).write('controller', 'fixture', 'fixture', reason);
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--import', 'tsx', path.resolve('src/cli.ts'), 'shift', '--crew', '--state-dir', stateDir, '--runs-dir', runsDir,
    '--repo', process.cwd(), '--shift-id', runId, '--duration', '1m', '--publish', 'local', '--lanes', 'lane-b',
    '--flaky-suites', 'nonexistent-fixture-suite.test.ts',
  ], { timeout: 40_000, windowsHide: true });
  const exported = JSON.parse(stdout).exportedPaths as string[];
  expect(exported.map((file) => path.basename(file))).toEqual(['run-log.txt', 'summary.md', 'morning-report.html', 'morning-report.json']);
  for (const file of exported) {
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toContain('~/project');
    expect(text).not.toContain('fixture-user');
    expect(text).not.toContain(secret);
  }
  expect(fs.readFileSync(exported[0]!, 'utf8')).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(JSON.parse(fs.readFileSync(exported[3]!, 'utf8')).crewActivity.runId).toBe(runId);
}, 45_000);
