import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runCrewShift } from '../src/crew/tools/shift.js';
import { git } from '../src/crew/tools/shared.js';
import type { Verification } from '../src/crew/tools/verifier-tools.js';
import { buildRepairPrompt, type executeBoundedRepair } from '../src/tirion-runner.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const target = 'src/route.ts';
const issue = { key: 'promise-issue', rule: 'typescript:S9383', type: 'BUG', severity: 'MAJOR', status: 'OPEN', line: 3,
  project: 'fixture', component: `fixture:${target}`, message: 'Handle the promise rejection',
  textRange: { startLine: 3, endLine: 3, startOffset: 2, endOffset: 8 } };

function fixture(statement: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-crew-promises-'));
  dirs.push(dir);
  const repoRoot = path.join(dir, 'repo');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'node_modules\n');
  fs.writeFileSync(path.join(repoRoot, target), `async function send(): Promise<number> { return 1; }\nexport async function GET() {\n  ${statement}\n}\n`);
  fs.writeFileSync(path.join(repoRoot, 'tsconfig.json'), '{"compilerOptions":{"strict":true,"target":"ES2022","types":[]},"include":["src"]}');
  git(['init', '-q'], repoRoot);
  git(['add', '.'], repoRoot);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture'], repoRoot);
  return { repoRoot, stateDir, duration: '2m', budgetUsd: 1, lanes: ['sonar_public_test'] as const,
    sonarProjectKey: 'fixture', sonarHostUrl: 'https://sonar.invalid', sonarPollAttempts: 1 };
}

it('admits a Sonar promise job, rejects new compiler errors, and drafts only the checked fix', async () => {
  const config = fixture('send();');
  const attempts: string[] = [];
  let head = '';
  const repair = vi.fn<typeof executeBoundedRepair>(async (options) => {
    const { worktreeDir, baseCommit, branchName, analysis } = options;
    const file = path.join(worktreeDir, target);
    const source = fs.readFileSync(file, 'utf8');
    expect(buildRepairPrompt(analysis, 1, null)).toContain('FLAGGED EXPRESSION:\nsend()');
    if (attempts.length) expect(analysis.selectedFinding.rootCause).toContain('new TypeScript errors');
    fs.writeFileSync(file, '\n\n' + source.replace('  send();', attempts.length ? '  await send();'
      : '  await send();\n  const bad: number = "not a number";'));
    expect(await options.quickVerify?.(worktreeDir)).toMatchObject({ passed: true });
    git(['-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qam', 'handle rejection'], worktreeDir);
    head = git(['rev-parse', 'HEAD'], worktreeDir);
    attempts.push(head);
    return { succeeded: true, baseCommit, branchName, headCommit: head, worktreeDir, attempts: [],
      patchSha256: null, diffStat: '', totalCostUsd: 0,
      protectedTestsAudit: { passed: true, snapshotDigest: '', modifiedFiles: [], deletedFiles: [], additiveTestFiles: [] } };
  });

  const sonarReads: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(config.sonarHostUrl);
    sonarReads.push(url.pathname);
    if (url.pathname.endsWith('/issues/search')) return Response.json(url.searchParams.has('pullRequest') ? { total: 0 } : { total: 1, issues: [issue] });
    if (url.pathname.endsWith('/project_status')) return Response.json({ projectStatus: { status: 'OK' }, revision: head });
    if (url.pathname.endsWith('/project_pull_requests/list')) return Response.json({ pullRequests: [{ key: '7', commit: { sha: head } }] });
    throw new Error(`Unexpected fake Sonar call: ${url.pathname}`);
  };

  let pr: { number: number; headRefName: string; headRefOid: string; body: string; url: string; isDraft: boolean } | undefined;
  const ghRunner = vi.fn((args: string[]) => {
    const value = (flag: string) => args[args.indexOf(flag) + 1]!;
    if (args[1] === 'list') return JSON.stringify(pr ? [pr] : []);
    if (args[1] === 'view') return JSON.stringify(pr);
    if (args[1] === 'create') {
      expect(args).toContain('--draft');
      expect(value('--title')).toMatch(/\[Nightwatch\] fix\(umami\/[^)]+\.ts\): .+ \(typescript:S[0-9]+\)$/);
      pr = { number: 7, headRefName: value('--head'), headRefOid: head, body: value('--body'), url: 'https://github.invalid/pull/7', isDraft: true };
      return pr.url;
    }
    if (args[1] === 'edit' && pr) { pr.body = fs.readFileSync(value('--body-file'), 'utf8'); return ''; }
    throw new Error(`Unexpected fake GitHub call: ${args.join(' ')}`);
  });
  const gitRunner = vi.fn((args: string[]) => args.includes('--name-only') ? `${target}\n` : '');
  const run = await runCrewShift({ ...config, publishMode: 'github', githubPublishRepo: 'solnikhil/umami', fetchImpl }, { repair, ghRunner, gitRunner });
  expect(run.reason).toBe('idle_done');
  expect(attempts).toHaveLength(2);
  expect(ghRunner.mock.calls.filter(([args]) => args[1] === 'create')).toHaveLength(1);
  expect(gitRunner.mock.calls.filter(([args]) => args.includes('push'))).toHaveLength(1);
  expect(sonarReads).toEqual(expect.arrayContaining(['/api/issues/search', '/api/qualitygates/project_status']));
  expect(pr?.headRefOid).toBe(attempts[1]);
  expect(pr?.body).toContain('static_recheck');
  expect(pr?.body).toContain('TypeScript compiler API');
  expect(pr?.body).toContain('not a behavioral replay');
  expect(pr?.body).toContain('TypeScript comparison: pass');
  expect(pr?.body).toContain('If the promise rejects, the await throws');
  expect(pr?.body).toContain('check request latency and response/error ordering');
  const verifiedDir = path.join(config.stateDir, 'crew-tools', 'verified');
  const receipt = JSON.parse(fs.readFileSync(path.join(verifiedDir, fs.readdirSync(verifiedDir)[0]!), 'utf8')) as Verification;
  expect(receipt.replay).toMatchObject({ evidenceKind: 'static_recheck', typeScriptCheck: { outcome: 'pass' },
    base: { compilerObservation: { check: { status: 'defect' } } }, head: { compilerObservation: { check: { status: 'fixed' } } } });
}, 45_000);

it('does not reserve any budget if the flagged promise is already handled on the committed base', async () => {
  const config = fixture('await send();');
  const repair = vi.fn(async () => { throw new Error('no paid work should run'); });
  const forbidden = () => { throw new Error('no GitHub calls should run'); };
  const result = await runCrewShift({ ...config, publishMode: 'local', fetchImpl: async () => Response.json({ total: 1, issues: [issue] }) },
    { repair, ghRunner: forbidden, gitRunner: forbidden });
  expect(repair).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(config.stateDir, 'budget.jsonl'))).toBe(false);
  expect(fs.readFileSync(result.reportPath, 'utf8')).toContain('not reproduced on the current code, nothing spent');
}, 30_000);
