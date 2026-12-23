import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CrewMailbox } from '../src/crew/mailbox.js';
import { readRunLogEvents } from '../src/crew/runlog.js';
import { readWorld } from './crew-fakes.js';

const TSX = path.resolve('node_modules/tsx/dist/cli.mjs');
const CHILD = path.resolve('tests/fixtures/crew-roles-child.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function start(args: string[]) {
  const child = spawn(process.execPath, [TSX, CHILD, ...args], {
    stdio: 'ignore',
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  return { child, exited };
}

function killTree(pid: number): void {
  if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else process.kill(-pid, 'SIGKILL');
}

/** Call counts after the kill and restart. A call in flight at the kill runs twice; finished work never does. */
const CASES: Array<[string, Record<string, number>]> = [
  ['scout', { list: 2, tirion: 1, verify: 1, push: 1, create: 1 }],
  ['fixer-before-commit', { tirion: 2, verify: 1, push: 1, create: 1 }],
  ['fixer-after-commit', { tirion: 1, verify: 1, push: 1, create: 1 }],
  ['verifier', { tirion: 1, verify: 2, push: 1, create: 1 }],
  ['publisher-before-push', { tirion: 1, verify: 1, push: 1, create: 1 }],
  ['publisher-after-push', { tirion: 1, verify: 1, push: 1, create: 1 }],
  ['publisher-waiting', { tirion: 1, verify: 1, push: 1, create: 1, gate: 2 }],
];

describe('real process-tree kill of the crew in each role', () => {
  it.each(CASES)(
    'killed in %s: restarts and finishes without repeating finished work',
    async (point, calls) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-kill-role-'));
      const first = start([dir, point]);
      try {
        for (let i = 0; i < 300 && !fs.existsSync(path.join(dir, 'at-barrier')); i++) await sleep(50);
        expect(fs.existsSync(path.join(dir, 'at-barrier'))).toBe(true);
      } finally {
        killTree(first.child.pid!);
      }
      await first.exited;
      const state = path.join(dir, 'state');
      const log = path.join(state, 'runs', 'kill.jsonl');
      const before = readRunLogEvents(log).events;
      const firstStep = point === 'fixer-after-commit' || point === 'verifier';
      if (firstStep) {
        const box = await CrewMailbox.open(path.join(state, 'mailbox.json'), 'kill');
        await box.send('watcher', 'scout', { kind: 'tick', jobId: 'competing-tick', attempt: 1, reason: 'refresh' });
      }
      const second = start(point === 'fixer-after-commit' ? [dir, '', 'grace'] : [dir]);
      const code = await Promise.race([second.exited, sleep(45_000).then(() => 'timeout' as const)]);
      if (code === 'timeout') killTree(second.child.pid!);
      expect(code).toBe(0);
      const world = readWorld(dir);
      expect(world.calls).toMatchObject(calls);
      if (firstStep) {
        const interrupted = before.findLast((e) => e.event === 'step_start')!;
        const after = readRunLogEvents(log).events.slice(before.length);
        expect(after.find((e) => e.event === 'step_start')).toMatchObject({ role: interrupted.role, jobId: interrupted.jobId });
        expect(after.find((e) => e.event === 'resuming')?.detail).toMatch(/last finished: .*skip recorded results.*resume/);
        expect(fs.readFileSync(path.join(state, 'budget.jsonl'), 'utf8').match(/"t":"reserve"/g)).toHaveLength(1);
      }
      expect(Object.values(world.prs).map((p) => p.ready)).toEqual([true]);
    },
    90_000,
  );
});
