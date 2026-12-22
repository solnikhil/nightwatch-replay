import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';

it('reuses the first shift deadline and increments the persisted resume count after SIGKILL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-shift-resume-'));
  const file = (name: string) => path.join(dir, name);
  const state = () => fs.existsSync(file('crew-run.json')) ? JSON.parse(fs.readFileSync(file('crew-run.json'), 'utf8')) : undefined;
  const starts = ['1m', '10m'];
  const children: ReturnType<typeof start>[] = [];
  function start(duration: string) {
    const child = spawn(process.execPath, ['--import', 'tsx', path.resolve('tests/fixtures/crew-shift-resume-child.ts'), dir, duration], {
      stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    });
    let errors = '';
    child.stderr!.on('data', (data) => { errors += String(data); });
    const closed = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    const result = { child, closed, errors: () => errors };
    children.push(result);
    return result;
  }
  async function until(ready: () => boolean, process: ReturnType<typeof start>) {
    for (let tries = 0; tries < 160; tries++) {
      if (ready()) return;
      if (process.child.exitCode !== null) break;
      await sleep(100);
    }
    throw new Error(`child did not reach barrier: ${process.errors()}`);
  }
  try {
    const first = start(starts[0]!);
    await until(() => fs.existsSync(file('scouting')), first);
    const before = state();
    expect(before).toMatchObject({ runId: 'crashed-shift', resumeCount: 0, status: 'active' });
    expect(before.deadlineMs - before.startedAtMs).toBe(60_000);
    first.child.kill('SIGKILL');
    expect((await first.closed).signal).toBe('SIGKILL');

    const second = start(starts[1]!);
    await until(() => state()?.resumeCount === 1, second);
    expect(state()).toEqual({ ...before, resumeCount: 1 });
    expect(fs.readFileSync(file('shift-start'), 'utf8')).toBe(String(before.startedAtMs));
    fs.writeFileSync(file('STOP'), 'verified resume');
    expect((await second.closed).code, second.errors()).toBe(0);
  } finally {
    for (const { child, closed } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 45_000);
