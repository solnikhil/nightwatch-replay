import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildCrewTools } from '../src/crew/tools/index.js';
import { ALLOWED_FORK_REPOS } from '../src/github-publisher.js';
import { DEFAULT_FLAKY_STATISTICAL_RULE } from '../src/lane-b-flaky-test.js';
import { flakyHandoffId } from '../src/watch-shift.js';
import type { FlakyDetectionResult, SonarRawIssue } from '../src/types.js';
import { git } from '../src/crew/tools/shared.js';
import { CrewBudget } from '../src/crew/budget.js';
import { CrewJournal } from '../src/crew/journal.js';
import { handle, jobIdFor } from '../src/crew/roles/scout.js';
import { finding } from './crew-fakes.js';

it('keeps quiet ticks to one Sonar request and one open-PR list, with no suite runs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-scout-quiet-'));
  const project = 'test-project';
  const marker = path.join(dir, 'trial-ran');
  const flakySuite = 'would-run.test.mjs';
  const issues: SonarRawIssue[] = ['format', 'date'].map((name) => ({
    key: `issue-${name}`, rule: 'typescript:S7767', severity: 'MAJOR', component: `${project}:src/lib/${name}.ts`,
    project, line: 1, message: `fix ${name}`, type: 'CODE_SMELL', status: 'OPEN',
  }));
  const pages: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    expect(url.pathname).toBe('/api/issues/search');
    expect(url.searchParams.get('branch')).toBe('test-branch');
    pages.push(url.searchParams.get('p')!);
    return Response.json({ total: 501, issues });
  });
  const ghRunner = vi.fn((args: string[]) => {
    expect(args.slice(0, 2)).toEqual(['pr', 'list']);
    return JSON.stringify(issues.map((issue, i) => ({ number: i + 1, body: issue.key })));
  });
  const flakyTrialRunner = vi.fn(async () => { throw new Error('Scout tick started a flaky trial'); });
  const tools = buildCrewTools({ repoRoot: dir, stateDir: dir, sonarProjectKey: project, sonarBranch: 'test-branch',
    githubPublishRepo: [...ALLOWED_FORK_REPOS][0], repairDriver: 'tirion', tirionProviderProfile: 'unused',
    tirionModel: 'unused', maxModelRequests: 1, attemptTimeoutSec: 1,
    lanes: ['sonar_public_test', 'lane_a_additive_test', 'lane_b_flaky_test'], flakySuites: [flakySuite], flakyRuns: 1,
    fetchImpl,
  }, { ghRunner, flakyTrialRunner });
  try {
    fs.mkdirSync(path.join(dir, 'src', 'lib'), { recursive: true });
    for (const name of ['format', 'date']) {
      fs.writeFileSync(path.join(dir, 'src', 'lib', `${name}.ts`), `export function ${name}(s: string) { return +s; }\n`);
      fs.writeFileSync(path.join(dir, 'src', 'lib', `${name}.test.ts`), `import { ${name} } from './${name}.js';\n`);
    }
    fs.writeFileSync(path.join(dir, flakySuite), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran');`);
    git(['init', '-q'], dir);
    git(['add', '.'], dir);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture'], dir);
    const note = vi.fn();
    const context = {
      journal: CrewJournal.open(path.join(dir, 'journal')), now: Date.now, signal: new AbortController().signal,
      runId: 'quiet', maxJobs: 4, note, tools: tools.scout,
      budget: new CrewBudget(path.join(dir, 'budget'), { nightCapUsd: 1, perJobCapUsd: 0.5, startedAtMs: Date.now(), durationMs: 1000 }),
    };
    for (const jobId of ['boot', 'scheduled-1', 'scheduled-2']) {
      fetchImpl.mockClear(); ghRunner.mockClear(); note.mockClear();
      expect(await handle({ kind: 'tick', jobId, attempt: 1, reason: 'quiet fixture' }, context)).toEqual([]);
      expect(note).toHaveBeenCalledTimes(2); // Both findings matched open PRs from the same snapshot.
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(ghRunner).toHaveBeenCalledTimes(1);
      expect(flakyTrialRunner).not.toHaveBeenCalled();
      expect(fs.existsSync(marker)).toBe(false);
    }
    expect(pages).toEqual(['1', '2', '1']);
  } finally {
    tools.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps a repair-eligible flaky diagnosis when the current shift has filled its admission cap', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flaky-cap-'));
  try {
    const repoBase = 'a'.repeat(40);
    const suiteFile = 'flaky.test.ts';
    const diagnosisId = flakyHandoffId(suiteFile, repoBase);
    const detection: FlakyDetectionResult = {
      suiteFile, repoRoot: dir, baseCommit: repoBase, tz: 'UTC', tzVariantsChecked: [],
      runs: 4, passedRuns: 2, failedRuns: 2, flakeRate: 0.5, wilsonCi95: [0.15, 0.85],
      classification: 'flaky', statisticalRule: DEFAULT_FLAKY_STATISTICAL_RULE,
      failingTestNames: [], failingAssertions: [], meanDurationMs: 0, minDurationMs: 0, maxDurationMs: 0,
      trials: [], tzVariantResults: [], detectedAt: new Date().toISOString(),
    };
    const flakyFinding = { ...finding, lane: 'flaky' as const, data: { flakyDiagnosisId: diagnosisId } };
    const diagnoseFlaky = vi.fn(async () => ({ summary: 'source timer leak', job: { repoBase, finding: flakyFinding } }));
    const context = {
      journal: CrewJournal.open(path.join(dir, 'journal.json')), now: Date.now, signal: new AbortController().signal,
      runId: 'first', maxJobs: 1, note: () => {},
      tools: { listFindings: async () => ({ repoBase, findings: [finding] }), openPrLookup: async () => () => null, diagnoseFlaky },
      budget: new CrewBudget(path.join(dir, 'budget'), { nightCapUsd: 1, perJobCapUsd: 0.5, startedAtMs: Date.now(), durationMs: 1000 }),
    };
    const tick = (jobId: string) => ({ kind: 'tick' as const, jobId, attempt: 1, reason: 'test' });
    const handoff = { kind: 'flaky_detected' as const, jobId: diagnosisId, attempt: 1, detection };
    expect(await handle(tick('boot'), context)).toHaveLength(1);
    expect(await handle(handoff, context)).toEqual([]);
    expect(await handle(handoff, context)).toEqual([]);
    expect(diagnoseFlaky).toHaveBeenCalledTimes(1);
    const next = { ...context, runId: 'next' };
    const admitted = await handle(tick('next-boot'), next);
    expect(admitted).toMatchObject([{ to: 'fixer', message: { kind: 'fix_job', jobId: jobIdFor(flakyFinding), repoBase } }]);
    expect(await handle(tick('next-boot'), next)).toEqual(admitted);
    expect(diagnoseFlaky).toHaveBeenCalledTimes(1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('admits new findings on later ticks, replays interrupted handoffs, and caps the whole run', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-scout-'));
  try {
    const file = path.join(dir, 'journal.json');
    const now = Date.now;
    const first = finding;
    const second = { ...finding, findingId: 'second' };
    const third = { ...finding, findingId: 'third' };
    let findings = [first];
    const tick = (jobId: string, runId = 'run') => handle({ kind: 'tick', jobId, attempt: 1, reason: 'test' }, {
      journal: CrewJournal.open(file), now, signal: new AbortController().signal, runId, maxJobs: 2,
      budget: new CrewBudget(path.join(dir, 'budget'), { nightCapUsd: 1, perJobCapUsd: 0.5, startedAtMs: now(), durationMs: 1000 }),
      note: () => {}, tools: { listFindings: async () => ({ repoBase: 'base', findings }), openPrLookup: async () => () => null },
    });
    const ids = async (out: ReturnType<typeof tick>) => (await out).map(({ message }) => message.jobId);
    expect(await ids(tick('start'))).toEqual([jobIdFor(first)]);
    findings = [first, second, third];
    expect(await ids(tick('start'))).toEqual([jobIdFor(first)]);
    expect(await ids(tick('scheduled-1'))).toEqual([jobIdFor(second)]);
    expect(await ids(tick('scheduled-2'))).toEqual([]);
    expect(await ids(tick('another-start', 'another-run'))).toEqual([jobIdFor(third)]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
