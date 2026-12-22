import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCrew } from '../src/crew/crew.js';
import { CrewMailbox } from '../src/crew/mailbox.js';
import { NightwatchLedgerStore } from '../src/ledger-store.js';
import type { WatchExtras, WatchHooks } from '../src/crew/roles/watcher.js';
import { terminateProcessTree } from '../src/win-process-tree.js';
import { fakeTools, readWorld } from './crew-fakes.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-watch-'));
  dirs.push(dir);
  return dir;
};

const logText = (dir: string): string => {
  const runs = path.join(dir, 'runs');
  if (!fs.existsSync(runs)) return '';
  return (fs.readdirSync(runs, { recursive: true }) as string[])
    .filter((f) => f.endsWith('.log'))
    .map((f) => fs.readFileSync(path.join(runs, f), 'utf8'))
    .join('');
};

describe('watcher', () => {
  it('recovers an alarm from a prior process that died after persisting a drift outcome', async () => {
    const dir = temp();
    const ledgerPath = path.join(dir, 'ledger.sqlite');
    const prior = new NightwatchLedgerStore(ledgerPath);
    const row = {
      prId: 'pr-7', prHead: 'b'.repeat(40), baseCommit: 'c'.repeat(40), upstreamCommit: 'a'.repeat(40),
      outcome: 'broken' as const, evidenceKind: 'static_recheck' as const, executed: false,
      claimsBehavioralReplay: false, reason: null, conflictFiles: [], carriedFromCommit: null,
      carriedFromOutcome: null, detail: {}, checkedAt: new Date().toISOString(),
    };
    prior.recordDriftOutcome(row);
    prior.recordDriftOutcome({ ...row, prId: 'pr-8', outcome: 'still_valid' });
    prior.close();
    const extras = (_hooks: WatchHooks): WatchExtras => ({
      initDrift: async () => {},
      fetchDue: () => false,
      fetchAgain: async () => {},
      driftStep: async () => false,
      driftOutcomes: () => {
        const ledger = new NightwatchLedgerStore(ledgerPath);
        try { return ledger.listDriftOutcomes(); } finally { ledger.close(); }
      },
      flakyRoundAvailable: () => false,
      flakyRound: async () => false,
      track: (_bucket, work) => work(),
      logAccounting: () => {},
    });
    const config = {
        stateDir: dir,
        runId: 'r1',
        deadlineMs: Date.now() + 15_000,
        graceMs: 0,
        stopWhenIdle: true,
        idleMs: 50,
        nightCapUsd: 5,
        perJobCapUsd: 0.5,
        maxJobs: 1,
        watch: { untilDeadline: false, intervalMs: 60_000, extras },
    };
    await runCrew(config, fakeTools(dir));
    const result = await runCrew(config, fakeTools(dir));
    const mailbox = await CrewMailbox.open(path.join(dir, 'mailbox.json'), config.runId);
    expect((await mailbox.deliveries()).filter((d) => d.message.from.id === 'watcher')).toHaveLength(1);
    const report = fs.readFileSync(result.reportPath, 'utf8');
    expect(report).toContain('pr-7 is broken');
    expect(report).not.toContain('pr-8');
  }, 20_000);

  it('keeps its schedule across a process-tree kill', async () => {
    const dir = temp();
    const start = (seconds: number) => {
      const child = spawn(
        process.execPath,
        [path.resolve('node_modules/tsx/dist/cli.mjs'), path.resolve('tests/fixtures/crew-watch-child.ts'), dir, String(seconds)],
        { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' },
      );
      const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
      return { child, closed };
    };
    const ticks = () => new Set(logText(dir).match(/w1-watch-\d+/g) ?? []).size;

    const first = start(60);
    const until = Date.now() + 25_000;
    while (ticks() < 1 && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    const before = ticks();
    await terminateProcessTree(first.child.pid!, { graceMs: 100 });
    await first.closed;
    expect(before).toBeGreaterThan(0);

    // The killed controller's lease has to lapse first.
    await new Promise((r) => setTimeout(r, 2_000));
    const second = start(5);
    let errors = '';
    second.child.stderr!.on('data', (d) => (errors += String(d)));
    const code = await second.closed;
    expect(code, errors.slice(0, 600)).toBe(0);
    expect(ticks()).toBeGreaterThan(before);
    expect(readWorld(dir).calls['tirion']).toBe(1);
  }, 60_000);
});
