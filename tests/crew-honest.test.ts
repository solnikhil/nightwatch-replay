import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  additiveOutcome,
  classifySonarWait,
  classifyVitestRun,
  combineOutcomes,
  describeRun,
  isLegacyNotRunSummary,
  NOT_RUN_EXIT_CODE,
  outcomeBadge,
  publicOutcome,
  receiptPublicOutcome,
  rejects,
} from '../src/crew/honest.js';
import { MessageError, parseTestOutcome, parseTestRun, validateMessage } from '../src/crew/messages.js';
import { isoWithOffset, readRunLogEvents, RunLog } from '../src/crew/runlog.js';
import { runVitestFiles } from '../src/verifier.js';
import { ProcessTreeRegistry } from '../src/win-process-tree.js';

describe('tri-state test outcome', () => {
  it('refuses booleans and anything that is not pass, fail or not_run', () => {
    for (const bad of [true, false, 0, 1, 'passed', 'PASS', null, undefined]) {
      expect(() => parseTestOutcome(bad)).toThrow(MessageError);
    }
    expect(parseTestOutcome('not_run')).toBe('not_run');
  });

  it('requires a reason on not_run', () => {
    expect(() => parseTestRun({ outcome: 'not_run' })).toThrow(/needs a reason/);
    expect(parseTestRun({ outcome: 'not_run', reason: 'no public test files selected' }).reason).toMatch(/no public/);
  });

  it('combines strictly: pass only when every part passed, any fail rejects, not_run alone does not reject', () => {
    expect(combineOutcomes(['pass', 'pass'])).toBe('pass');
    expect(combineOutcomes(['pass', 'not_run'])).toBe('not_run');
    expect(combineOutcomes([])).toBe('not_run');
    expect(combineOutcomes(['pass', 'fail', 'not_run'])).toBe('fail');
    expect(rejects('not_run', 'pass')).toBe(false);
    expect(rejects('pass', 'fail')).toBe(true);
  });

  it('never prints "pass" for not_run', () => {
    const line = describeRun('public tests', { outcome: 'not_run', reason: 'no public test files selected' });
    expect(line).toBe('public tests: not run (no public test files selected)');
    expect(line).not.toMatch(/pass/i);
    expect(outcomeBadge('not_run')).toBe('NOT RUN');
  });
});

describe('classifyVitestRun', () => {
  it('maps a clean run with passing tests to pass', () => {
    expect(classifyVitestRun({ exitCode: 0, output: ' Test Files  1 passed (1)\n      Tests  4 passed (4)' }).outcome).toBe('pass');
  });
  it('maps exit 0 with zero collected tests to not_run', () => {
    const r = classifyVitestRun({ exitCode: 0, output: ' Test Files  1 passed (1)\n      Tests  no tests' });
    expect(r.outcome).toBe('not_run');
  });
  it('maps "No test files found" to not_run', () => {
    expect(classifyVitestRun({ exitCode: 1, output: 'No test files found, exiting with code 1' }).outcome).toBe('not_run');
  });
  it('maps a spawn error, a timeout and a missing CLI to not_run, not fail', () => {
    expect(classifyVitestRun({ exitCode: -1, output: '\nspawn error: spawn EPERM' }).outcome).toBe('not_run');
    expect(classifyVitestRun({ exitCode: 1, output: '[nightwatch] command timed out after 90000ms' }).outcome).toBe('not_run');
    expect(classifyVitestRun({ exitCode: 127, output: 'Vitest CLI not available' }).outcome).toBe('not_run');
  });
  it('reads the test summary before looking for environment errors', () => {
    const failed = ' stderr | a.test.ts\nENOENT: no such file\n      Tests  1 failed (1)';
    expect(classifyVitestRun({ exitCode: 1, output: failed }).outcome).toBe('fail');
    const passed = 'EPERM: operation not permitted\n      Tests  2 skipped | 3 passed (5)';
    expect(classifyVitestRun({ exitCode: 0, output: passed }).outcome).toBe('pass');
    expect(classifyVitestRun({ exitCode: 1, output: 'Error: ENOENT\n      Tests  no tests' }).outcome).toBe('not_run');
  });
  it('maps a real assertion failure to fail', () => {
    expect(classifyVitestRun({ exitCode: 1, output: ' FAIL  a.test.ts\n      Tests  1 failed | 2 passed (3)' }).outcome).toBe('fail');
  });
});

describe('runVitestFiles never reports pass when nothing ran', () => {
  const registry = new ProcessTreeRegistry();
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nw-honest-'));

  it('empty list -> not_run, passed false, exit code not 0', async () => {
    const r = await runVitestFiles({ worktreeDir: tmp(), testFiles: [], processRegistry: registry });
    expect(r.outcome).toBe('not_run');
    expect(r.passed).toBe(false);
    expect(r.exitCode).toBe(NOT_RUN_EXIT_CODE);
    expect(r.reason).toMatch(/no public test files selected/);
    expect(r.output).not.toMatch(/pass/i);
  });

  it('listed files that are absent at the commit -> not_run', async () => {
    const r = await runVitestFiles({ worktreeDir: tmp(), testFiles: ['tests/missing.test.ts'], processRegistry: registry });
    expect(r.outcome).toBe('not_run');
    expect(r.passed).toBe(false);
    expect(r.exitCode).not.toBe(0);
  });
});

describe('old rows are read, not rewritten', () => {
  it('reads the old "no files" strings as not_run', () => {
    expect(isLegacyNotRunSummary('No test files specified.')).toBe(true);
    expect(isLegacyNotRunSummary('No matching test files present at commit.')).toBe(true);
    expect(isLegacyNotRunSummary('Tests 3 passed')).toBe(false);
    const old = { publicTestsPassed: true, publicTestsSummary: 'No test files specified.' };
    expect(publicOutcome(old)).toBe('not_run');
    expect(Object.keys(old)).toEqual(['publicTestsPassed', 'publicTestsSummary']);
  });
  it('falls back to the boolean for old real runs, and prefers the new field', () => {
    expect(publicOutcome({ publicTestsPassed: true, publicTestsSummary: 'Tests 3 passed' })).toBe('pass');
    expect(publicOutcome({ publicTestsPassed: false })).toBe('fail');
    expect(publicOutcome({ publicTestsPassed: false, publicTestsOutcome: 'not_run' })).toBe('not_run');
    const receipt = { headPublicTestsPassed: true, headCommit: 'abc' };
    expect(receiptPublicOutcome(receipt)).toBe('unknown');
    const head = { commit: 'abc', publicTestsPassed: true, publicTestsSummary: 'No test files specified.' };
    expect(receiptPublicOutcome(receipt, { head })).toBe('not_run');
    expect(receiptPublicOutcome(receipt, { head: { ...head, publicTestsSummary: 'Tests 3 passed' } })).toBe('pass');
    expect(receiptPublicOutcome(receipt, { head: { ...head, commit: 'other' } })).toBe('unknown');
    expect(receiptPublicOutcome({ headPublicTestsPassed: false, headPublicTestsOutcome: 'not_run' })).toBe('not_run');
  });
  it('treats an empty additive list that "passed" as not_run', () => {
    expect(additiveOutcome({ additiveTestsPassed: true, additiveTestsRun: [] })).toBe('not_run');
    expect(additiveOutcome({ additiveTestsPassed: true, additiveTestsRun: ['a'] })).toBe('pass');
  });
});

describe('classifySonarWait', () => {
  const unanalysed = { status: 'unavailable', qualityGateStatus: 'NONE', analyzedCommitSha: null, analysisDate: null };
  it('is pending while the wait is open and never_analysed once it ended', () => {
    expect(classifySonarWait(unanalysed, false)).toBe('pending');
    expect(classifySonarWait(unanalysed, true)).toBe('never_analysed');
    expect(classifySonarWait({ ...unanalysed, qualityGateStatus: null }, true)).toBe('not_checked');
    expect(classifySonarWait({ status: 'not_checked' }, false)).toBe('not_checked');
  });
  it('does not call an analysed-but-unbound result never_analysed', () => {
    const analysed = { status: 'unavailable', qualityGateStatus: 'OK', analyzedCommitSha: 'abc', analysisDate: '2026-12-22' };
    expect(classifySonarWait(analysed, true)).toBe('pending');
  });
  it('passes through passed and failed', () => {
    expect(classifySonarWait({ status: 'passed' }, true)).toBe('passed');
    expect(classifySonarWait({ status: 'failed' }, false)).toBe('failed');
  });
});

describe('message validators', () => {
  const good = { kind: 'candidate', jobId: 'job1', attempt: 1, commit: 'abcdef1', worktree: '/w', spendUsd: 0.5 };
  it('accepts a good message as object or JSON string', () => {
    expect(validateMessage(good).kind).toBe('candidate');
    expect(validateMessage(JSON.stringify(good)).kind).toBe('candidate');
  });
  it('rejects bad shapes', () => {
    expect(() => validateMessage('{nope')).toThrow(/not valid JSON/);
    expect(() => validateMessage({ ...good, kind: 'mystery' })).toThrow(/unknown message kind/);
    expect(() => validateMessage({ ...good, jobId: '' })).toThrow(/jobId/);
    expect(() => validateMessage({ ...good, attempt: 3 })).toThrow(/single allowed retry/);
    expect(() => validateMessage({ ...good, attempt: 0 })).toThrow(/attempt/);
    expect(() => validateMessage({ ...good, commit: 'zzz' })).toThrow(/commit/);
    expect(() => validateMessage({ ...good, spendUsd: -1 })).toThrow(/spendUsd/);
    expect(() => validateMessage({ ...good, worktree: undefined })).toThrow(/worktree/);
  });
  it('refuses a boolean where a test run is expected', () => {
    const verified = {
      kind: 'verified', jobId: 'j', attempt: 1, commit: 'abcdef1', evidence: {},
      publicTests: true, additiveTests: { outcome: 'pass' },
    };
    expect(() => validateMessage(verified)).toThrow(MessageError);
    expect(validateMessage({ ...verified, publicTests: { outcome: 'not_run', reason: 'none selected' } }).kind).toBe('verified');
  });
});

describe('run log', () => {
  it('writes readable lines with an offset timestamp, a JSONL twin and a heartbeat after five minutes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-runlog-'));
    let now = new Date('2026-12-22T03:00:00Z').getTime();
    const log = new RunLog(dir, 'run-1', () => new Date(now));
    log.write('scout', 'job1', 'picked', 'token=abc123456789012345678901234567890 more');
    expect(log.heartbeatIfDue()).toBe(false);
    now += 5 * 60_000;
    expect(log.heartbeatIfDue('alive')).toBe(true);
    const lines = fs.readFileSync(log.logPath, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d scout\s+job1\s+picked/);
    expect(lines[1]).toContain('heartbeat');
    const { events, skipped } = readRunLogEvents(log.jsonlPath);
    expect(events.map((e) => e.event)).toEqual(['picked', 'heartbeat']);
    expect(skipped).toBe(0);
    fs.appendFileSync(log.jsonlPath, '{"at": "torn');
    expect(readRunLogEvents(log.jsonlPath).skipped).toBe(1);
    log.write('fixer', 'job1', 'after-torn');
    expect(readRunLogEvents(log.jsonlPath).events.at(-1)?.event).toBe('after-torn');
    expect(isoWithOffset(new Date())).toMatch(/[+-]\d\d:\d\d$/);
    expect(() => new RunLog(dir, '../evil')).toThrow(/unsafe run id/);
  });
});
