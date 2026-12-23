import fs from 'node:fs';
import path from 'node:path';
import { NightwatchLedgerStore } from '../../src/ledger-store.js';
import { ShiftExtras } from '../../src/watch-shift.js';

const dir = process.argv[2]!;
const ledger = new NightwatchLedgerStore(path.join(dir, 'nightwatch-ledger.sqlite'));
let calls = 0;
try {
  const extras = new ShiftExtras({
    stateDir: dir, repoRoot: dir, shiftId: 'restart', ledger, now: Date.now, deadlineMs: Date.now() + 60_000,
    log: () => {}, flakyRuns: 5, watchRoundRuns: 2, flakySuites: ['fixture.test.ts'], flakyTzVariants: [],
    currentCommit: () => 'a'.repeat(40), shouldStop: () => false,
    trialRunner: async ({ tz }) => {
      calls += 1;
      if (calls === 4) {
        setInterval(() => {}, 1_000);
        fs.writeFileSync(path.join(dir, 'mid-piece'), 'one trial of the second piece completed');
        await new Promise(() => {});
      }
      const passed = calls === 2;
      return { tz, shuffleSeed: null, passed, exitCode: passed ? 0 : 1, durationMs: 1,
        failingTests: [], failingAssertions: [], errorExcerpt: null };
    },
  });
  await extras.flakyRound();
  await extras.flakyRound();
} finally {
  ledger.close();
}
