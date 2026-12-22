import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCrew, type CrewConfig } from '../src/crew/crew.js';
import { fakeTools, readWorld, type FakeOptions } from './crew-fakes.js';

async function run(options: FakeOptions, extra: Partial<CrewConfig> = {}, seed?: (stateDir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-roles-'));
  seed?.(path.join(dir, 'state'));
  const tools = fakeTools(dir, options);
  const config: CrewConfig = {
    stateDir: path.join(dir, 'state'),
    runId: 'r1',
    deadlineMs: Date.now() + 15_000,
    graceMs: 0,
    idleMs: 10,
    stopWhenIdle: true,
    nightCapUsd: 10,
    allowPromoteReady: true,
    perJobCapUsd: 2,
    maxJobs: 3,
    sonarWait: { maxPolls: 2, limitMs: 60_000, intervalMs: 20 },
    ...extra,
  };
  const result = await runCrew(config, tools);
  return {
    dir,
    config,
    tools,
    result,
    world: readWorld(dir),
    report: fs.readFileSync(result.reportPath, 'utf8'),
    log: fs.readFileSync(result.logPath, 'utf8'),
  };
}

describe('crew roles', () => {
  it('takes a finding to a ready PR, and a second run spends nothing', async () => {
    const first = await run({});
    expect(first.result.reason).toBe('idle_done');
    expect(first.world.calls).toMatchObject({ tirion: 1, verify: 1, create: 1, gate: 1 });
    const [pr] = Object.values(first.world.prs);
    expect(pr!.ready).toBe(true);
    expect(pr!.body).toContain('public tests pass: src/a.test.ts');
    expect(pr!.body).toContain('SonarQube: passed');
    expect(first.report).toContain('pr_ready');
    expect(first.log).toContain('scout -> fixer: fix_job because');
    expect(first.log).toContain('fixer -> verifier: candidate');

    await runCrew({ ...first.config, runId: 'r2', deadlineMs: Date.now() + 15_000 }, first.tools);
    expect(readWorld(first.dir).calls).toMatchObject({ tirion: 1, create: 1 });
  });

  it('retries one rejection once, then hands the job to a person', async () => {
    const { world, report } = await run({ checks: ['fail'] });
    expect(world.calls).toMatchObject({ tirion: 2, verify: 2 });
    expect(world.calls['push']).toBeUndefined();
    expect(report).toContain('needs_human');
    expect(report).toContain('rejected twice');
  });

  it('does not send a base non-reproduction back to Fixer', async () => {
    const { world, report } = await run({ checks: ['not_reproduced_on_base'] });
    expect(world.calls).toMatchObject({ tirion: 1, verify: 1 });
    expect(world.calls['push']).toBeUndefined();
    expect(report).toContain('not reproduced on the current code during verification; no further session');
    expect(report).not.toContain('retry_job');
  });

  it('blocks a never-analysed commit after the poll limit and leaves the PR a draft', async () => {
    const { world, report } = await run({ gate: 'never_analysed' });
    expect(world.calls['gate']).toBe(2);
    expect(report).toContain('sonar_never_analysed');
    expect(Object.values(world.prs)[0]!.ready).toBe(false);
  });

  it('waits for its paced slot instead of failing the job', async () => {
    const { world, report } = await run({}, {}, (stateDir) => {
      // A killed session's reservation: still charged, so the next full session is ahead of the pace.
      fs.mkdirSync(stateDir, { recursive: true });
      const row = { t: 'reserve', id: 'dead', jobId: 'other', attempt: 1, usd: 2, at: new Date().toISOString() };
      fs.writeFileSync(path.join(stateDir, 'budget.jsonl'), `${JSON.stringify(row)}\n`);
    });
    expect(world.calls['tirion']).toBe(1);
    expect(report).toContain('pr_ready');
  });

  it('never claims public tests passed when none ran', async () => {
    const { world, report } = await run({ publicOutcome: 'not_run' });
    const [pr] = Object.values(world.prs);
    expect(pr!.body).not.toContain('public tests pass');
    expect(pr!.body).toContain('public tests: not run');
    expect(pr!.ready).toBe(false);
    expect(report).toContain('pr_blocked');
  });
});
