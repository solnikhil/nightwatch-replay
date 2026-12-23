import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { buildCrewTools } from '../src/crew/tools/index.js';
import { runCrewShift } from '../src/crew/tools/shift.js';
import { evaluateSonarPrCandidateGate } from '../src/sonar-gate.js';
import { resolveSonarSettings } from '../src/sonar-settings.js';

const delegate = vi.hoisted(() => ({ shift: vi.fn() }));
vi.mock('../src/crew/tools/shift.js', async (load) => ({
  ...await load<typeof import('../src/crew/tools/shift.js')>(),
  runCrewShift: delegate.shift,
}));

const dirs: string[] = [];
function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-sonar-cli-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  delegate.shift.mockReset();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { force: true, recursive: true });
});

it('uses the shared default host and controller credentials when shift argv omits --sonar-host', async () => {
  vi.stubEnv('SONAR_HOST_URL', undefined);
  vi.stubEnv('SONAR_BRANCH', 'test-branch');
  vi.stubEnv('SONAR_TOKEN', 'test-credential');
  const repoRoot = temp();
  const stateDir = temp();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const calls: string[] = [];
  delegate.shift.mockImplementation(async (options: Parameters<typeof runCrewShift>[0]) => {
    const tools = buildCrewTools({ ...options, repairDriver: 'deterministic_test_patch',
      tirionProviderProfile: 'test', tirionModel: 'test', maxModelRequests: 1, attemptTimeoutSec: 1, lanes: [],
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        calls.push(url.toString());
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-credential');
        return Response.json(url.pathname.endsWith('/project_status')
          ? { projectStatus: { status: 'OK' }, revision: 'head' } : {});
      },
    }, { ghRunner: () => { throw new Error('no GitHub calls expected'); } });
    try {
      expect(await tools.publisher.gate(33, 'head', new AbortController().signal)).toMatchObject({ status: 'passed' });
    } finally {
      tools.close();
    }
  });
  await main(['shift', '--repo', repoRoot, '--state-dir', stateDir, '--publish', 'github',
    '--github-repo', 'solnikhil/umami', '--sonar-project', 'fixture']);
  expect(calls).toContain('https://sonarcloud.io/api/qualitygates/project_status?projectKey=fixture&pullRequest=33');
});

it('strips only trailing slashes from explicit and environment Sonar hosts', () => {
  vi.stubEnv('SONAR_HOST_URL', ' https://env.invalid/// ');
  expect(resolveSonarSettings({ sonarHostUrl: ' https://input.invalid/a//b/// ' }).sonarHostUrl).toBe('https://input.invalid/a//b');
  expect(resolveSonarSettings({ sonarHostUrl: '  ' }).sonarHostUrl).toBe('https://env.invalid');
  expect(resolveSonarSettings({ sonarHostUrl: '///' }).sonarHostUrl).toBe('');
});

it('refuses a GitHub shift before creating state when the PR gate denies access', async () => {
  const { runCrewShift: run } = await vi.importActual<typeof import('../src/crew/tools/shift.js')>('../src/crew/tools/shift.js');
  const root = temp();
  const stateDir = path.join(root, 'state');
  await expect(run({ repoRoot: root, stateDir, duration: '1h', budgetUsd: 1,
    publishMode: 'github', githubPublishRepo: 'solnikhil/umami', sonarProbePr: '33',
    fetchImpl: async () => new Response(null, { status: 403 }),
  })).rejects.toThrow(/working SonarQube PR gate access: .*HTTP 403/);
  expect(fs.existsSync(stateDir)).toBe(false);
});

it('retries an unreadable gate and only a valid response supplies a verdict', async () => {
  const answers = [() => { throw new Error('network down'); }, () => Response.json({}),
    () => new Response(null, { status: 403 }), () => Response.json({ projectStatus: { status: 'NONE' } })];
  const gate = await evaluateSonarPrCandidateGate({ hostUrl: 'https://example.invalid', projectKey: 'p',
    pullRequestKey: '33', pollAttempts: 4, pollIntervalMs: 0, fetchImpl: async (input) =>
      String(input).includes('/project_status') ? answers.shift()!() : Response.json({ pullRequests: [] }),
  });
  expect(answers).toHaveLength(0);
  expect(gate).toMatchObject({ status: 'unavailable', qualityGateStatus: 'NONE' });
});
