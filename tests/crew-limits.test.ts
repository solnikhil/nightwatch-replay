import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCrew } from '../src/crew/crew.js';
import { limitFrom } from '../src/crew/limits.js';
import { fakeTools, readWorld } from './crew-fakes.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const run = (dir: string, tools: ReturnType<typeof fakeTools>) =>
  runCrew(
    {
      stateDir: dir,
      runId: 'r1',
      deadlineMs: Date.now() + 15_000,
      graceMs: 0,
      stopWhenIdle: true,
      idleMs: 100,
      nightCapUsd: 5,
      perJobCapUsd: 0.5,
      maxJobs: 1,
    },
    tools,
  );

describe('a check that could not run', () => {
  it.each([
    { checks: ['not_run', 'pass'] as const, verifies: 2, person: false },
    { checks: ['not_run'] as const, verifies: 3, person: true },
  ])('retries verification without a paid session: $checks', async ({ checks, verifies, person }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-notrun-'));
    dirs.push(dir);
    const result = await run(dir, fakeTools(dir, { checks: [...checks] }));
    expect(readWorld(dir).calls).toMatchObject({ tirion: 1, verify: verifies });
    expect(fs.readFileSync(result.reportPath, 'utf8').includes('needs_human')).toBe(person);
  }, 20_000);
});

describe('marking ready', () => {
  it('leaves a PR that passes everything as a draft unless promotion is allowed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-draft-'));
    dirs.push(dir);
    const result = await run(dir, fakeTools(dir));
    expect(Object.values(readWorld(dir).prs)[0]?.ready).toBe(false);
    expect(fs.readFileSync(result.reportPath, 'utf8')).toContain('ready for review, left as draft');
  }, 20_000);
});

describe('service limits', () => {
  it('recognises each service and ignores ordinary errors', () => {
    expect(limitFrom('claude', "You've hit your usage limit")?.waitMs).toBeGreaterThan(60_000);
    expect(limitFrom('github', 'HTTP 403: API rate limit exceeded')?.service).toBe('github');
    expect(limitFrom('sonarqube', 'SonarCloud issues/search failed: 429 Too Many Requests')?.service).toBe('sonarqube');
    expect(limitFrom('claude', 'tests failed')).toBeUndefined();
  });

  it('pauses the service, gives the job back and runs it after the limit lifts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-limit-'));
    dirs.push(dir);
    const tools = fakeTools(dir);
    let limitedCalls = 0;
    const repair = tools.fixer.repair.bind(tools.fixer);
    // More hits than the five delivery attempts the mailbox allows: none of them may count.
    tools.fixer.repair = async (input) => {
      if (limitedCalls < 6) {
        limitedCalls++;
        throw limitFrom('claude', 'rate limit: retry after 1s', 0.01)!;
      }
      return repair(input);
    };

    const result = await runCrew(
      {
        stateDir: dir,
        runId: 'r1',
        deadlineMs: Date.now() + 15_000,
        graceMs: 0,
        stopWhenIdle: true,
        idleMs: 100,
        nightCapUsd: 5,
        perJobCapUsd: 0.5,
        maxJobs: 1,
        allowPromoteReady: true,
      },
      tools,
    );

    expect(result.reason).toBe('idle_done');
    expect(limitedCalls).toBe(6);
    expect(readWorld(dir).calls['tirion']).toBe(1);
    expect(Object.values(readWorld(dir).prs)[0]?.ready).toBe(true);
    expect(fs.readFileSync(result.logPath, 'utf8')).toMatch(/paused.*claude limited, not before/);
    const report = fs.readFileSync(result.reportPath, 'utf8');
    expect(report).toContain('claude paused');
    expect(report).not.toContain('needs_human');
  }, 20_000);
});
