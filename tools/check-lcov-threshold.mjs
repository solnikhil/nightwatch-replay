#!/usr/bin/env node
/**
 * check-lcov-threshold.mjs
 * Parse an LCOV file and exit 1 if line coverage is below the given threshold.
 *
 * Usage: node tools/check-lcov-threshold.mjs [lcov-file] [threshold-pct]
 *   lcov-file     path to lcov.info  (default: coverage/lcov.info)
 *   threshold-pct minimum %          (default: 80)
 */

import fs from 'node:fs';
import path from 'node:path';

const workspaceRoot = path.resolve(process.cwd());
const rawLcovArg = process.argv[2] ?? 'coverage/lcov.info';
const lcovPath = path.resolve(workspaceRoot, rawLcovArg);
const coverageDir = path.join(workspaceRoot, 'coverage');

// Validate path: must be under coverage/ and end with .info
if (!lcovPath.startsWith(coverageDir + path.sep) || !lcovPath.endsWith('.info')) {
  console.error('[check:coverage] Invalid LCOV file path');
  process.exit(1);
}

const lcovFile = lcovPath;
const threshold = Number(process.argv[3] ?? 80);

if (!fs.existsSync(lcovFile)) {
  console.error('[check:coverage] LCOV file not found');
  process.exit(1);
}

const content = fs.readFileSync(lcovFile, 'utf8');
const lines = content.split(/\r?\n/);

/** @type {{ file: string; lf: number; lh: number }[]} */
const records = [];
let currentFile = '(unknown)';
let currentLF = 0;
let currentLH = 0;

for (const line of lines) {
  if (line.startsWith('SF:')) {
    currentFile = line.slice(3).trim();
    currentLF = 0;
    currentLH = 0;
  } else if (line.startsWith('LF:')) {
    currentLF = Number(line.slice(3).trim());
  } else if (line.startsWith('LH:')) {
    currentLH = Number(line.slice(3).trim());
  } else if (line === 'end_of_record') {
    records.push({ file: currentFile, lf: currentLF, lh: currentLH });
    currentFile = '(unknown)';
    currentLF = 0;
    currentLH = 0;
  }
}

let totalLF = 0;
let totalLH = 0;

console.log('\nLine coverage per file:');
console.log('─'.repeat(72));
for (const rec of records) {
  const pct = rec.lf === 0 ? 'N/A' : `${((rec.lh / rec.lf) * 100).toFixed(1)}%`;
  console.log(`  ${rec.file.padEnd(60)} ${String(rec.lh).padStart(5)}/${String(rec.lf).padEnd(5)} ${pct}`);
  totalLF += rec.lf;
  totalLH += rec.lh;
}
console.log('─'.repeat(72));

if (totalLF === 0) {
  console.error('[check:coverage] FAIL — no instrumented lines found (LF=0). Check coverage include/exclude config.');
  process.exit(1);
}

const totalPct = (totalLH / totalLF) * 100;
console.log(`\nTotal: ${totalLH}/${totalLF} lines hit — ${totalPct.toFixed(1)}% (threshold: ${threshold}%)\n`);

if (totalPct < threshold) {
  console.error(`[check:coverage] FAIL — ${totalPct.toFixed(1)}% < ${threshold}% required.`);
  process.exit(1);
}

console.log(`[check:coverage] PASS — ${totalPct.toFixed(1)}% >= ${threshold}% required.`);
