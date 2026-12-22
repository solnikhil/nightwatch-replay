import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readParentLinks, readPidRecord, scopedTirionPids, writePidRecord } from '../src/scoped-tirion.js';
import { ProcessTreeRegistry, recordSpawnedPids } from '../src/win-process-tree.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFileSync: vi.fn(),
}));

const dirs: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-pids-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  recordSpawnedPids(undefined);
  dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
});

describe('readParentLinks', () => {
  it('parses PID pairs on each line and skips malformed or out-of-range values', () => {
    vi.mocked(execFileSync).mockReturnValueOnce([
      '  100\t0  ',
      '',
      '200',
      ' 301 100',
      '302 -1',
      '-2 100',
      '303 100x',
      '304 1.5',
      '305 1e2',
      '306 9007199254740992',
      '9007199254740992 100',
    ].join('\r\n') + '\n307 301\n');

    expect(readParentLinks()).toEqual(new Map([[100, 0], [301, 100], [307, 301]]));
  });
});

describe('scoped Tirion PIDs', () => {
  it('counts recorded PIDs and controller descendants, never an unrelated process', () => {
    const dir = tmp();
    writePidRecord(dir, { controllers: [100], pids: [200] });
    // 301 is a grandchild of the (dead) controller 100; 400 belongs to another session.
    const links = () => new Map([[301, 300], [300, 100], [400, 1]]);
    expect(scopedTirionPids(dir, [200, 301, 400], [], links)).toEqual([200, 301]);
  });

  it('counts nothing when this run started nothing', () => {
    expect(scopedTirionPids(tmp(), [400], [], () => new Map())).toEqual([]);
  });

  it('records registry children while they run', async () => {
    const dir = tmp();
    recordSpawnedPids(dir);
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 200)']);
    new ProcessTreeRegistry().register(child);
    expect(readPidRecord(dir)).toEqual({ controllers: [process.pid], pids: [child.pid] });
    await new Promise((resolve) => child.once('close', resolve));
    expect(readPidRecord(dir).pids).toEqual([]);
  });
});
