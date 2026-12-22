#!/usr/bin/env node
/**
 * tools/run-e2e.mjs
 * Zero-spend end-to-end behavioral replay verification for Nightwatch Replay.
 * Replays frozen behavioral bundles for Umami PR #1 (S7767 parseTime) and
 * Umami PR #6 (S8786 excludeShareFilterParam) against their real base & head commits,
 * validates commit-bound receipts, and renders the Morning Report without spending
 * Tirion budget or creating PRs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distEntry = path.join(projectRoot, 'dist', 'e2e-replay.js');

if (!fs.existsSync(distEntry)) {
  console.error('Built dist/e2e-replay.js not found. Run "npm run build" first.');
  process.exit(1);
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
  }
  return flags;
}

const flags = parseFlags(process.argv.slice(2));
const repoRoot = path.resolve(
  typeof flags.repo === 'string' ? flags.repo : path.resolve(projectRoot, '..', 'umami-reference'),
);
const workStateDir = typeof flags['out-dir'] === 'string' ? path.resolve(flags['out-dir']) : undefined;
const skipLiveSonar = Boolean(flags['skip-live-sonar']);

const { runBehavioralE2eReplay } = await import(new URL('../dist/e2e-replay.js', import.meta.url).href);

const summary = await runBehavioralE2eReplay({
  repoRoot,
  projectRoot,
  workStateDir,
  skipLiveSonar,
});

console.log(JSON.stringify(summary, null, 2));
if (!summary.passed) {
  process.exitCode = 1;
}
