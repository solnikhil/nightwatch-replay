import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { CrewMailbox } from '../src/crew/mailbox.js';
import { isProcessAlive, terminateProcessTree } from '../src/win-process-tree.js';

const fixture = path.resolve('tests/fixtures/crew-reporter-child.ts');
function start(dir: string, mode: 'kill' | 'resume') {
  const child = spawn(process.execPath, ['--import', 'tsx', fixture, dir, mode], {
    stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
  });
  let stderr = '';
  child.stderr!.on('data', (data) => { stderr += String(data); });
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
  return { child, closed, errors: () => stderr };
}

it('retains complete artifacts across a real Reporter process-tree kill and rebuilds from recorded state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-kill-reporter-'));
  const json = path.join(dir, 'reports', 'morning-report.json');
  const previous = '{"schemaVersion":1,"previous":true}\n';
  const barrier = path.join(dir, 'report-barrier');
  fs.mkdirSync(path.dirname(json));
  fs.writeFileSync(json, previous);
  const box = await CrewMailbox.open(path.join(dir, 'mailbox.json'), 'report-crash');
  await box.send('controller', 'reporter', { kind: 'needs_human', jobId: 'persisted', attempt: 1, reason: 'check recorded issue' });
  const children = [start(dir, 'kill')];
  try {
    const first = children[0]!;
    for (let i = 0; i < 240 && !fs.existsSync(barrier) && first.child.exitCode === null; i++) await sleep(100);
    expect(fs.existsSync(barrier), first.errors()).toBe(true);
    const { pid, tmp } = JSON.parse(fs.readFileSync(barrier, 'utf8')) as { pid: number; tmp: string };
    expect(isProcessAlive(pid)).toBe(true);
    expect(JSON.parse(fs.readFileSync(tmp, 'utf8')).crewActivity.problems[0].reason).toBe('check recorded issue');
    await terminateProcessTree(first.child.pid!, { graceMs: 100 });
    expect(await first.closed).not.toBe(0);
    const reapDeadline = Date.now() + 1_000;
    while (isProcessAlive(pid) && Date.now() < reapDeadline) await sleep(50);
    expect(isProcessAlive(pid)).toBe(false);
    expect(fs.readFileSync(json, 'utf8')).toBe(previous);

    const resumed = start(dir, 'resume');
    children.push(resumed);
    expect(await resumed.closed, resumed.errors()).toBe(0);
    const report = JSON.parse(fs.readFileSync(json, 'utf8'));
    expect(report.crewActivity.problems).toEqual([
      { kind: 'needs_human', target: 'persisted', reason: 'check recorded issue' },
      { kind: 'no_fix_completed', target: 'run', reason: 'no fix passed verification' },
    ]);
    expect(fs.readFileSync(path.join(dir, 'reports', 'morning-report.html'), 'utf8')).toContain('check recorded issue');
  } finally {
    for (const { child, closed } of children) {
      if (child.exitCode === null && child.signalCode === null) await terminateProcessTree(child.pid!, { graceMs: 100 });
      await closed;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 70_000);
