import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunLease } from '../src/crew/lease.js';
import { checkCrewState } from '../src/crew/preflight-state.js';

const dirs: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-preflight-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const failed = async (dir: string) => (await checkCrewState(dir)).filter((c) => c.status === 'fail').map((c) => c.id);

describe('crew preflight', () => {
  it('passes a fresh state directory', async () => {
    expect(await failed(tmp())).toEqual([]);
  });

  it('fails on a STOP file, a live lease and unreadable state files', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'STOP'), 'stop');
    fs.writeFileSync(path.join(dir, 'mailbox.json'), '{torn');
    fs.writeFileSync(path.join(dir, 'journal.json'), '{torn');
    const lease = RunLease.acquire(path.join(dir, 'controller.lease'), 'other');
    expect(await failed(dir)).toEqual(['crew_stop_file', 'crew_lease', 'crew_state_files']);
    lease.release();
  });
});
