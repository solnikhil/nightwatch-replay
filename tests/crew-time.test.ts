import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { runCrew } from '../src/crew/crew.js';
import { readWatchState } from '../src/watch-shift.js';
import { fakeTools } from './crew-fakes.js';

it('persists repair and idle time in a crew run without watch or drift', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-time-'));
  try {
    let clock = 1000;
    const now = () => clock++;
    const tools = fakeTools(stateDir);
    tools.scout.listFindings = async () => {
      clock += 20;
      return { repoBase: 'base', findings: [] };
    };
    // Leave enough fake time for Scout to finish and the controller to enter an idle wait.
    const result = await runCrew({
      stateDir, runId: 'plain', now, deadlineMs: 1200, graceMs: 0, idleMs: 5,
      nightCapUsd: 1, perJobCapUsd: 0.5, maxJobs: 1,
    }, tools);
    expect(result.reason).toBe('deadline');
    const log = fs.readFileSync(result.logPath, 'utf8');
    expect(log).toMatch(/step_start Scout tick \(run start\)/);
    expect(log).toMatch(/step_end Scout tick \(run start\) \(\d+ ms\): found 0 Sonar candidate\(s\); admitted 0/);
    const state = readWatchState(stateDir);
    expect(state?.shiftId).toBe('plain');
    expect(state?.accounting.repairMs).toBeGreaterThanOrEqual(20);
    expect(state?.accounting.idleMs).toBeGreaterThan(0);
    expect(state?.accounting).toMatchObject({ driftMs: 0, flakyMs: 0 });
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
