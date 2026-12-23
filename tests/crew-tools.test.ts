/** The real crew tools over a local git repo. Paid repair, replay, gh and git push are injected fakes. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CrewJournal } from '../src/crew/journal.js';
import { crewMarker, handle, WaitStore } from '../src/crew/roles/publisher.js';
import { jobRecord, record } from '../src/crew/roles/role.js';
import { jobIdFor } from '../src/crew/roles/scout.js';
import { NightwatchLedgerStore } from '../src/ledger-store.js';
import { OmegaCheckpointEngine } from '../src/omega-checkpoints.js';
import { captureRecoverySnapshot, verifyPostRecoveryInvariants } from '../src/recovery-proof.js';
import { buildCrewTools, type CrewToolsDeps } from '../src/crew/tools/index.js';
import { runCrewShift } from '../src/crew/tools/shift.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function tempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-crew-tools-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = () => 1;\n');
  fs.writeFileSync(path.join(repo, 'src', 'a.test.ts'), "import { a } from './a.js';\nit('a', () => a());\n");
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@local.invalid');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  return { dir, repo, stateDir: path.join(dir, 'state') };
}

const source = {
  findingId: 'f-1',
  fingerprint: 'fp-1',
  ruleId: 'rule-1',
  file: 'src/a.ts',
  symbol: 'a',
  title: 'fix a',
  rootCause: 'returns 1',
  source: 'sonarcloud',
};
const ranking = { eligibleCandidates: [{ finding: source }], laneACandidates: [] };
const audit = { passed: true, snapshotDigest: 'd', modifiedFiles: [], deletedFiles: [], additiveTestFiles: [] };

function check(commit: string, role: 'base' | 'head') {
  return {
    commit,
    role,
    independentEvidencePassed: role === 'head',
    independentEvidenceExitCode: role === 'head' ? 0 : 1,
    independentEvidenceOutput: role,
    publicTestsPassed: true,
    publicTestsOutcome: 'pass',
    publicTestsExitCode: 0,
    publicTestsSummary: 'ok',
    additiveTestsRun: [],
    additiveTestsPassed: true,
    additiveTestsOutcome: 'not_run',
    additiveTestsOutput: '',
    durationMs: 1,
    executedAt: new Date().toISOString(),
  };
}

const forbidden = () => {
  throw new Error('GitHub must not be touched');
};

function fakes(stateDir: string, extra: Record<string, unknown> = {}): CrewToolsDeps {
  return {
    scoutLoader: async () => ranking,
    prepare: async ({ analysis, runId }: any) => ({
      analysis,
      diagnosisOnly: false,
      evidence: {
        bundleId: 'b-1',
        runId,
        findingId: 'f-1',
        repoRoot: analysis.repoRoot,
        baseCommit: analysis.baseCommit,
        evidenceDir: path.join(stateDir, 'evidence'),
        evidenceSha256: 'e'.repeat(64),
      },
    }),
    baseEvidenceCheck: async ({ worktreeDir, evidence }: any) => {
      expect(git(worktreeDir, 'rev-parse', 'HEAD')).toBe(evidence.baseCommit);
      return { passed: false, exitCode: 1, durationMs: 1, output: JSON.stringify({
        findingId: evidence.findingId, total: 2,
        results: [{ kind: 'defect', passed: false, error: 'wrong result' }, { kind: 'regression', passed: true }],
      }) };
    },
    repair: async ({ worktreeDir, baseCommit, branchName }: any) => {
      fs.writeFileSync(path.join(worktreeDir, 'src', 'a.ts'), 'export const a = () => 2;\n');
      git(worktreeDir, 'commit', '-qam', 'fix');
      const headCommit = git(worktreeDir, 'rev-parse', 'HEAD');
      return { succeeded: true, baseCommit, headCommit, branchName, worktreeDir, attempts: [] };
    },
    replay: async ({ runId, baseCommit, headCommit }: any) => ({
      replayId: 'r-1',
      runId,
      verifierVersion: 'test',
      evidenceKind: 'behavioral_replay',
      baseCommit,
      headCommit,
      evidenceSha256: 'e'.repeat(64),
      base: check(baseCommit, 'base'),
      head: check(headCommit, 'head'),
      differentialVerdict: 'fixed',
      protectedTestsAudit: audit,
      executedAt: new Date().toISOString(),
    }),
    ghRunner: forbidden,
    gitRunner: forbidden,
    ...extra,
  } as unknown as CrewToolsDeps;
}

const config = (repoRoot: string, stateDir: string) => ({
  repoRoot,
  stateDir,
  repairDriver: 'tirion' as const,
  tirionProviderProfile: 'p',
  tirionModel: 'm',
  maxModelRequests: 1,
  attemptTimeoutSec: 30,
  lanes: ['sonar_public_test' as const],
});

describe('real crew tools', () => {
  it('takes a finding to a local candidate without pushing or calling GitHub', async () => {
    const { repo, stateDir } = tempRepo();
    const result = await runCrewShift(
      {
        repoRoot: repo,
        stateDir,
        duration: '1h',
        budgetUsd: 1,
        publishMode: 'local',
        githubPublishRepo: 'solnikhil/umami',
        lanes: ['sonar_public_test'],
      },
      fakes(stateDir),
    );

    const report = fs.readFileSync(result.reportPath, 'utf8');
    expect(report).toContain('local mode');
    const jobId = jobIdFor({ lane: 'repair', findingId: 'f-1' } as never);
    const candidate = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'crew-tools', 'local-candidate', `${jobId}.json`), 'utf8'),
    );
    expect(candidate.body).toContain(crewMarker(jobId));
    expect(candidate.body).toContain('public tests pass: src/a.test.ts');

    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'), { readOnly: true });
    const omega = await OmegaCheckpointEngine.open(stateDir);
    try {
      const receipt = ledger.getReceiptByRun(jobId);
      expect(receipt).toBeDefined();
      expect(await omega.findByNightwatchRunId(`${jobId}-verify`)).toMatchObject({
        id: receipt!.omegaRunId,
        status: 'succeeded',
        endedAt: expect.any(String),
        checkpoints: expect.arrayContaining([{
          id: expect.any(String), createdAt: expect.any(String), status: 'succeeded',
          reason: `receipt_issued:${receipt!.receiptId}`, metadata: { receiptId: receipt!.receiptId },
        }]),
      });
    } finally {
      omega.close();
      ledger.close();
    }

    // A kill between jobs must not classify the already issued receipt as interrupted work.
    const inspectors = { processTreeInspector: () => [], liveTirionInspector: () => [] };
    const preKill = await captureRecoverySnapshot({ stateDir, phase: 'pre_kill', ...inspectors });
    const postKill = await captureRecoverySnapshot({ stateDir, phase: 'post_kill', ...inspectors });
    const postRecovery = await captureRecoverySnapshot({ stateDir, phase: 'post_recovery', ...inspectors });
    expect(preKill.omegaRuns).toContainEqual(expect.objectContaining({ nightwatchRunId: `${jobId}-verify` }));
    expect(verifyPostRecoveryInvariants({ mode: 'manual_reboot', preKill, postKill, postRecovery }).invariants)
      .toContainEqual(expect.objectContaining({
        name: 'interrupted_run_recovered', passed: true, detail: expect.stringContaining('No Omega run was mid-flight'),
      }));

    const tools = buildCrewTools(config(repo, stateDir), fakes(stateDir));
    expect((await tools.fixer.findCommit(jobId, 1))?.commit).toBe(candidate.commit);
    expect(await tools.fixer.findCommit(jobId, 2)).toBeNull();
    tools.close();
    // The reference repository is never written to.
    expect(git(repo, 'branch', '--list', 'nightwatch/*')).toBe('');
  });

  it.each([
    { exitCode: 0, passed: true, output: '{}' },
    { exitCode: 1, passed: false, output: 'module failed to import' },
    { exitCode: 1, passed: false, output: JSON.stringify({ findingId: 'wrong-finding', total: 1,
      results: [{ kind: 'defect', passed: false, error: 'wrong result' }] }) },
    { exitCode: 1, passed: false, output: JSON.stringify({ findingId: 'f-1', total: 2,
      results: [{ kind: 'defect', passed: false, error: 'wrong result' }, { kind: 'regression', passed: false }] }) },
    { exitCode: 127, passed: false, output: 'runner not found' },
    { exitCode: -1, passed: false, output: 'timed out' },
  ])('ends with no paid session on a non-reproducing base (exit $exitCode)', async (base) => {
    const { repo, stateDir } = tempRepo();
    const result = await runCrewShift(
      { repoRoot: repo, stateDir, duration: '1h', budgetUsd: 1, publishMode: 'local', lanes: ['sonar_public_test'] },
      fakes(stateDir, { baseEvidenceCheck: async () => ({ ...base, durationMs: 1 }), repair: forbidden, replay: forbidden }),
    );
    const report = fs.readFileSync(result.reportPath, 'utf8');
    expect(report).toContain('not reproduced on the current code, nothing spent');
    expect(fs.existsSync(path.join(stateDir, 'budget.jsonl'))).toBe(false);
  });

  it('blocks an additive test written by a developer agent', async () => {
    const { repo, stateDir } = tempRepo();
    const prepare = fakes(stateDir).prepare as any;
    const result = await runCrewShift(
      { repoRoot: repo, stateDir, duration: '1h', budgetUsd: 1, publishMode: 'local', lanes: ['sonar_public_test'] },
      fakes(stateDir, {
        prepare: async (params: any) => {
          const prepared = await prepare(params);
          const additiveTestProvenance = { authoringMethod: 'developer_agent_authored', commitToPr: false };
          return { ...prepared, evidence: { ...prepared.evidence, additiveTestProvenance } };
        },
      }),
    );
    expect(fs.readFileSync(result.reportPath, 'utf8')).toContain('publishing blocked: developer_agent_authored');
    expect(fs.readFileSync(result.morningHtmlPath, 'utf8')).toContain('Incomplete recorded provenance');
    expect(fs.existsSync(path.join(stateDir, 'crew-tools', 'local-candidate'))).toBe(false);
  });

  it('charges the full cap when a session leaves no cost behind', async () => {
    const { repo, stateDir } = tempRepo();
    const deps = fakes(stateDir, {
      repair: async () => ({ succeeded: false, headCommit: null, attempts: [{ usage: null, errorSummary: 'boom' }] }),
    });
    const tools = buildCrewTools(config(repo, stateDir), deps);
    const { repoBase, findings } = await tools.scout.listFindings(new AbortController().signal);
    const finding = findings[0]!;
    const result = await tools.fixer.repair({
      finding,
      repoBase,
      jobId: jobIdFor(finding),
      attempt: 1,
      capUsd: 0.3,
      signal: new AbortController().signal,
    });
    tools.close();
    expect(result).toEqual({ failed: 'boom', spendUsd: 0.3 });
  });

  it('publishes once, and leaves PRs without the crew marker alone', async () => {
    const { repo, stateDir } = tempRepo();
    const commit = 'c'.repeat(40);
    const prs: Array<Record<string, unknown>> = [
      { number: 3, headRefName: 'someone/else', headRefOid: commit, body: 'hand written', title: 'other' },
    ];
    const writes: string[] = [];
    const ghRunner = (args: string[]) => {
      const [, verb] = args;
      if (verb === 'list') {
        const head = args.indexOf('--head');
        return JSON.stringify(head < 0 ? prs : prs.filter((p) => p['headRefName'] === args[head + 1]));
      }
      if (verb === 'view') return JSON.stringify(prs.find((p) => String(p['number']) === args[2]) ?? prs.at(-1));
      writes.push(verb!);
      if (verb === 'create') {
        const value = (flag: string) => args[args.indexOf(flag) + 1];
        prs.push({ number: 9, headRefName: value('--head'), headRefOid: commit, body: value('--body'), url: 'u' });
        return 'u';
      }
      return '';
    };
    const tools = buildCrewTools(
      { ...config(repo, stateDir), publishMode: 'github', githubPublishRepo: 'solnikhil/umami' },
      { ghRunner, gitRunner: (args) => (args.includes('--name-only') ? 'src/a.ts\n' : '') },
    );
    fs.mkdirSync(path.join(stateDir, 'crew-tools', 'verified'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'crew-tools', 'verified', 'job-1.json'), JSON.stringify({ commit }));
    const input = { jobId: 'job-1', job: { repoBase: 'b'.repeat(40), finding: { findingId: 'f-1' } } as never, commit, title: 't' };

    await expect(tools.publisher.publish({ ...input, jobId: 'job-2', body: 'x' })).rejects.toThrow('no verification');
    const first = await tools.publisher.publish({ ...input, body: crewMarker('job-1') });
    const second = await tools.publisher.publish({ ...input, body: crewMarker('job-1') });
    expect(second.pr).toBe(first.pr);
    expect(writes.filter((w) => w === 'create')).toHaveLength(1);
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'), { readOnly: true });
    expect(ledger.listPrCandidates()).toMatchObject([{ runId: 'job-1', headCommit: commit, prNumber: first.pr }]);
    ledger.close();

    writes.length = 0;
    await expect(tools.publisher.updateBody(3, 'mine now')).rejects.toThrow('crew marker');
    await expect(tools.publisher.markReady(3, commit)).rejects.toThrow('crew marker');
    expect(writes).toEqual([]);
    tools.close();
  });

  it('records a reused crew PR in the ledger when an earlier run died before doing so', async () => {
    const { dir, repo, stateDir } = tempRepo();
    const commit = 'c'.repeat(40);
    const jobId = 'job-1';
    const open = { number: 9, headRefName: 'nightwatch/job-1', headRefOid: commit, body: crewMarker(jobId), isDraft: true, url: 'u' };
    const writes: string[] = [];
    const ghRunner = (args: string[]) => {
      if (args[1] === 'list') return JSON.stringify([open]);
      writes.push(args[1]!);
      return '';
    };
    const tools = buildCrewTools(
      { ...config(repo, stateDir), publishMode: 'github', githubPublishRepo: 'solnikhil/umami' },
      { ghRunner, gitRunner: forbidden },
    );
    fs.mkdirSync(path.join(stateDir, 'crew-tools', 'verified'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'crew-tools', 'verified', `${jobId}.json`), JSON.stringify({ commit }));
    const journal = CrewJournal.open(path.join(dir, 'journal.json'));
    const context = {
      journal,
      budget: {} as never,
      now: Date.now,
      signal: new AbortController().signal,
      tools: tools.publisher,
      waits: new WaitStore(path.join(dir, 'waits.json')),
    };
    await record(context, jobId, 'job', { repoBase: 'b'.repeat(40), finding: { findingId: 'f-1', title: 't' } });
    const message = { kind: 'verified', jobId, attempt: 1, commit, evidence: {}, publicTests: { outcome: 'pass' } } as never;

    await handle(message, context);
    await tools.publisher.recordReused({ jobId, job: await jobRecord(context, jobId), commit, title: 't', body: open.body });

    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'), { readOnly: true });
    expect(ledger.listPrCandidates()).toMatchObject([{ runId: jobId, headCommit: commit, prNumber: 9, prState: 'draft' }]);
    expect(ledger.listPrCandidates()).toHaveLength(1);
    ledger.close();
    expect(writes).toEqual([]);
    tools.close();
  });

  it('refuses a publish repository outside the allowed forks', () => {
    const { repo, stateDir } = tempRepo();
    expect(() =>
      buildCrewTools({ ...config(repo, stateDir), publishMode: 'github', githubPublishRepo: 'umami-software/umami' }),
    ).toThrow();
  });

  it('wires `shift --crew` to the crew run (built CLI)', () => {
    const { dir, repo, stateDir } = tempRepo();
    const empty = path.join(dir, 'ranking.json');
    fs.writeFileSync(empty, JSON.stringify({ eligibleCandidates: [], laneACandidates: [] }));
    const args = ['shift', '--crew', '--repo', repo, '--state-dir', stateDir, '--duration', '1m'];
    const out = execFileSync(
      process.execPath,
      [path.join(root, 'dist', 'cli.js'), ...args, '--publish', 'local', '--scout-ranking', empty],
      { encoding: 'utf8', timeout: 15_000 },
    );
    expect(out).toContain('"reason": "idle_done"');
    expect(fs.existsSync(path.join(stateDir, 'crew-report.md'))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'mirror.git'))).toBe(false);
  });
});
