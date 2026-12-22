import fs from 'node:fs';
import path from 'node:path';
import { runCrewShift } from '../../src/crew/tools/shift.js';

const [stateDir, duration] = process.argv.slice(2) as [string, string];
await runCrewShift({
  repoRoot: process.cwd(), stateDir, shiftId: 'crashed-shift', duration, budgetUsd: 1, publishMode: 'local',
  watch: true, lanes: ['sonar_public_test'], flakySuites: [],
}, {
  async scoutLoader() {
    fs.writeFileSync(path.join(stateDir, 'scouting'), 'holding');
    setInterval(() => {}, 1000);
    return new Promise(() => {});
  },
});
