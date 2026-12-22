import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { runCrew } from '../src/crew/crew.js';
import { LeaseHeldError } from '../src/crew/lease.js';
import { runCrewShift } from '../src/crew/tools/shift.js';
import { fakeTools } from './crew-fakes.js';

it('refuses a competing shift before it can mutate the active run or enqueue a Scout tick', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-shift-lease-'));
  const file = (name: string) => path.join(stateDir, name);
  fs.writeFileSync(file('crew-run-id'), 'active');
  fs.writeFileSync(file('budget.jsonl'), '\n');
  const tools = fakeTools(stateDir);
  let atScout!: () => void;
  let releaseScout!: () => void;
  const started = new Promise<void>((resolve) => { atScout = resolve; });
  const blocked = new Promise<void>((resolve) => { releaseScout = resolve; });
  tools.scout.listFindings = async () => {
    atScout();
    await blocked;
    return { repoBase: 'base', findings: [] };
  };
  const first = runCrew({
    stateDir, runId: 'active', deadlineMs: Date.now() + 15_000, graceMs: 0,
    stopWhenIdle: true, nightCapUsd: 1, perJobCapUsd: 0.5, maxJobs: 1,
  }, tools);
  try {
    await Promise.race([started, first]);
    const names = ['mailbox.json', 'budget.jsonl', 'shift-start', 'crew-run-id'];
    const snapshot = () => names.map((name) => fs.readFileSync(file(name)));
    const before = snapshot();
    await expect(runCrewShift({
      repoRoot: stateDir, stateDir, publishMode: 'local', duration: '1m', budgetUsd: 1, shiftId: 'intruder',
    })).rejects.toBeInstanceOf(LeaseHeldError);
    expect(snapshot()).toEqual(before);
    await expect(runCrew({
      stateDir, runId: 'intruder', deadlineMs: Date.now() + 15_000, graceMs: 0,
      stopWhenIdle: true, nightCapUsd: 1, perJobCapUsd: 0.5, maxJobs: 1,
    }, tools)).rejects.toBeInstanceOf(LeaseHeldError);
    expect(snapshot()).toEqual(before);
  } finally {
    releaseScout();
    await first;
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
