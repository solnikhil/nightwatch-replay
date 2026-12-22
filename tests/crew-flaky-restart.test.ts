import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { NightwatchLedgerStore } from '../src/ledger-store.js';
import { flakyKey, readWatchState, ShiftExtras } from '../src/watch-shift.js';
import { terminateProcessTree } from '../src/win-process-tree.js';

it('recovers completed flaky counts after a process-tree kill halfway through the next piece', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flaky-kill-'));
  const suite = 'fixture.test.ts';
  const commit = 'a'.repeat(40);
  const key = flakyKey(suite, commit, 'UTC');
  fs.writeFileSync(path.join(dir, suite), '');
  const child = spawn(process.execPath, [path.resolve('node_modules/tsx/dist/cli.mjs'),
    path.resolve('tests/fixtures/flaky-piece-child.ts'), dir], {
    stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
  const stop = async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      await terminateProcessTree(child.pid, { graceMs: 100 });
    }
    await closed;
  };
  try {
    const marker = path.join(dir, 'mid-piece');
    const until = Date.now() + 20_000;
    while (!fs.existsSync(marker) && child.exitCode === null && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(fs.existsSync(marker), stderr).toBe(true);
    await stop();
    expect(readWatchState(dir)?.doneRounds).toEqual(['round-1']);
    expect(readWatchState(dir)?.flaky[key]).toMatchObject({ runs: 2, failures: 1, rounds: 1 });

    const ledger = new NightwatchLedgerStore(path.join(dir, 'nightwatch-ledger.sqlite'));
    try {
      let calls = 0;
      const resumed = new ShiftExtras({
        stateDir: dir, repoRoot: dir, shiftId: 'restart', ledger, now: Date.now, deadlineMs: Date.now() + 60_000,
        log: () => {}, flakyRuns: 5, watchRoundRuns: 2, flakySuites: [suite], flakyTzVariants: [],
        currentCommit: () => commit, shouldStop: () => false,
        trialRunner: async ({ tz }) => {
          const passed = ++calls !== 2;
          return { tz, shuffleSeed: null, passed, exitCode: passed ? 0 : 1, durationMs: 1,
            failingTests: [], failingAssertions: [], errorExcerpt: null };
        },
      });
      expect(resumed.nextFlakyHandoff()).toBeUndefined();
      while (await resumed.flakyRound()) { /* drain the finite quota */ }
      expect(calls).toBe(3);
      expect(resumed.snapshot.doneRounds).toEqual(['round-1', 'round-2', 'round-3']);
      expect(resumed.snapshot.flaky[key]).toMatchObject({ runs: 5, failures: 2, rounds: 3 });
      const ready = resumed.nextFlakyHandoff();
      expect(ready?.detection).toMatchObject({ suiteFile: suite, baseCommit: commit, runs: 5, failedRuns: 2 });
      resumed.markFlakyHandedOff(ready!.id);
      expect(resumed.nextFlakyHandoff()).toBeUndefined();
    } finally {
      ledger.close();
    }
  } finally {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
