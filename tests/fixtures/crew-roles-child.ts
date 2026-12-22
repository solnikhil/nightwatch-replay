/** Runs the crew with file-backed fakes, so a test can kill it at a barrier and start it again. */
import path from 'node:path';
import { runCrew } from '../../src/crew/crew.js';
import { fakeTools } from '../crew-fakes.js';

const [dir, barrier, grace] = process.argv.slice(2) as [string, string | undefined, string | undefined];

await runCrew(
  {
    stateDir: path.join(dir, 'state'),
    runId: 'kill',
    deadlineMs: Date.now() + 40_000,
    graceMs: grace ? 40_000 : 0,
    idleMs: 50,
    stopWhenIdle: true,
    leaseMs: 1500,
    heartbeatMs: 300,
    claimLeaseMs: 60_000,
    nightCapUsd: 10,
    allowPromoteReady: true,
    perJobCapUsd: 2,
    maxJobs: 1,
  },
  fakeTools(dir, barrier ? { barrier } : {}),
);
process.exit(0);
