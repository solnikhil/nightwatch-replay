import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runCrewShift } from '../../src/crew/tools/shift.js';

const [stateDir, duration] = process.argv.slice(2) as [string, string];
const result = await runCrewShift({
  repoRoot: process.cwd(), stateDir, shiftId: 'crashed-shift', duration, budgetUsd: 1, publishMode: 'local',
  watch: true, lanes: ['sonar_public_test'], flakySuites: [],
}, {
  async scoutLoader(_config, signal) {
    fs.writeFileSync(path.join(stateDir, `scouting-${duration}`), 'holding');
    // Hold Scout at the kill barrier, but release the timer and the promise on STOP after resume.
    await sleep(120_000, undefined, { signal });
    throw new Error('Scout barrier was not interrupted');
  },
});
if (result.reason !== 'stop_file') throw new Error(`Expected STOP after resume, got ${result.reason}`);
