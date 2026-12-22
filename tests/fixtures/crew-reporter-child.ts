import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runCrew } from '../../src/crew/crew.js';
import { fakeTools } from '../crew-fakes.js';

const [stateDir, mode] = process.argv.slice(2) as [string, 'kill' | 'resume'];
if (mode === 'kill') {
  // Hold the real process inside Reporter's publish boundary, after writing the real temporary JSON.
  const json = path.join(stateDir, 'reports', 'morning-report.json');
  const rename = fs.renameSync;
  fs.renameSync = (src, dest) => {
    if (dest === json) {
      const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
      fs.writeFileSync(path.join(stateDir, 'report-barrier'), JSON.stringify({ pid: descendant.pid, tmp: src }));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    rename(src, dest);
  };
}
await runCrew({
  stateDir, runId: 'report-crash', deadlineMs: Date.now() + 50_000, graceMs: 0,
  stopWhenIdle: true, nightCapUsd: 1, perJobCapUsd: 0.5, maxJobs: 0,
}, fakeTools(stateDir));
