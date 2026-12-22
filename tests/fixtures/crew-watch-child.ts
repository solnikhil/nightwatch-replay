import { runCrew } from '../../src/crew/crew.js';
import { fakeTools } from '../crew-fakes.js';

const [dir, seconds] = process.argv.slice(2) as [string, string];
await runCrew(
  {
    stateDir: dir,
    runId: 'w1',
    deadlineMs: Date.now() + Number(seconds) * 1000,
    graceMs: 0,
    stopWhenIdle: false,
    idleMs: 50,
    leaseMs: 1500,
    claimLeaseMs: 1500,
    nightCapUsd: 5,
    perJobCapUsd: 0.5,
    maxJobs: 1,
    watch: { untilDeadline: true, intervalMs: 300 },
  },
  fakeTools(dir),
);
