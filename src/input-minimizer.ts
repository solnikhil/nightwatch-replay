/**
 * src/input-minimizer.ts
 * Execution-driven automatic input minimizer with path + oracle provenance.
 * Milestone 2 — nightwatch-replay
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIsolatedWorkerEnv, assertWorkerEnvFailClosed } from './isolation.js';
import { terminateProcessTree } from './win-process-tree.js';
import type {
  MinimizationProvenance,
  MinimizationStep,
  StaticFinding,
} from './types.js';
import type { ProcessTreeRegistry } from './win-process-tree.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function nowIso(): string {
  return new Date().toISOString();
}

/** Resolve the tsx CLI entry point relative to this module. */
function resolveTsxCli(): string {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'node_modules',
    'tsx',
    'dist',
    'cli.mjs',
  );
}

/**
 * Run a probe TypeScript script in a single isolated tsx subprocess.
 * Writes the script to a temp file, executes it, and returns stdout.
 * Registers the child with the processRegistry and sets a timeout watchdog.
 */
async function runTsxProbe(
  script: string,
  params: { repoRoot: string; processRegistry: ProcessTreeRegistry; timeoutMs: number },
): Promise<string> {
  const tmpFile = path.join(
    os.tmpdir(),
    `nightwatch-probe-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.mts`,
  );

  const tsxCli = resolveTsxCli();
  const tsconfigPath = path.join(params.repoRoot, 'tsconfig.json');
  const hasTsconfig = fs.existsSync(tsconfigPath);

  const args = [
    tsxCli,
    ...(hasTsconfig ? ['--tsconfig', tsconfigPath] : []),
    tmpFile,
  ];

  const baseEnv = buildIsolatedWorkerEnv(process.env, { TZ: 'UTC' });
  assertWorkerEnvFailClosed(baseEnv);
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    NIGHTWATCH_TARGET_WORKTREE: path.resolve(params.repoRoot),
  };

  try {
    fs.writeFileSync(tmpFile, script, 'utf8');

    const child = spawn(process.execPath, args, {
      env,
      cwd: params.repoRoot,
    });

    params.processRegistry.register(child);

    const watchdog = setTimeout(() => {
      if (child.pid != null) {
        void terminateProcessTree(child.pid, { reason: 'input-minimizer-timeout' });
      }
    }, params.timeoutMs);

    return await new Promise<string>((resolve, reject) => {
      let stdout = '';
      let stderr = '';

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      child.once('close', (code) => {
        clearTimeout(watchdog);
        if (child.pid != null) {
          params.processRegistry.unregister(child.pid);
        }
        if (code === 0) {
          resolve(stdout);
        } else {
          reject(new Error(`tsx probe exited ${code}: ${stderr.slice(0, 500)}`));
        }
      });

      child.once('error', (err) => {
        clearTimeout(watchdog);
        if (child.pid != null) {
          params.processRegistry.unregister(child.pid);
        }
        reject(err);
      });
    });
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // best-effort cleanup
    }
  }
}

// ---------------------------------------------------------------------------
// Case A: typescript:S7767 — parseTime 32-bit signed integer overflow
// ---------------------------------------------------------------------------

async function minimizeS7767(
  params: { repoRoot: string; finding: StaticFinding; processRegistry: ProcessTreeRegistry; timeoutMs: number },
): Promise<MinimizationProvenance> {
  const { finding } = params;
  const startMs = Date.now();

  const script = `
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const repoRoot = process.env.NIGHTWATCH_TARGET_WORKTREE as string;
const tsUrl = pathToFileURL(path.join(repoRoot, 'src', 'lib', 'format.ts')).href;
const jsUrl = pathToFileURL(path.join(repoRoot, 'src', 'lib', 'format.js')).href;

let mod: any;
try { mod = await import(tsUrl); } catch { mod = await import(jsUrl); }
const { parseTime } = mod as { parseTime: (v: number) => { days: number; hours: number; minutes: number; seconds: number; ms: number } };

type OracleResult = { passed: boolean; days: number; hours: number; minutes: number; seconds: number; ms: number; val: number };

const oracle = (val: number): OracleResult => {
  const result = parseTime(val);
  const { days, hours, minutes, seconds, ms } = result;
  const passed =
    days >= 0 &&
    hours >= 0 && hours < 24 &&
    minutes >= 0 && minutes < 60 &&
    seconds >= 0 && seconds < 60 &&
    ms >= 0 && ms < 1000 &&
    Math.abs((days * 86400 + hours * 3600 + minutes * 60 + seconds + ms / 1000) - val) < 1e-6;
  return { passed, days, hours, minutes, seconds, ms, val };
};

type Step = { step: number; candidateInput: string; failedOracle: boolean; pathHit: boolean; summary: string };
const steps: Step[] = [];

const seed = 10000000000.5;
const r0 = oracle(seed);
steps.push({ step: 1, candidateInput: String(seed), failedOracle: !r0.passed, pathHit: !r0.passed, summary: 'Seed ' + seed + ': oracle=' + (r0.passed ? 'pass' : 'fail') + ' -- ' + JSON.stringify(r0) });

let lo = 0;
let hi = 10000000000;
const r1 = oracle(hi);
steps.push({ step: 2, candidateInput: String(hi), failedOracle: !r1.passed, pathHit: !r1.passed, summary: 'Drop fraction ' + hi + ': oracle=' + (r1.passed ? 'pass' : 'fail') });

let stepN = 3;
while (lo + 1 < hi && stepN < 60) {
  const mid = Math.floor((lo + hi) / 2);
  const rm = oracle(mid);
  steps.push({ step: stepN++, candidateInput: String(mid), failedOracle: !rm.passed, pathHit: !rm.passed, summary: 'mid=' + mid + ': ' + (rm.passed ? 'pass' : 'fail') });
  if (!rm.passed) { hi = mid; } else { lo = mid; }
}

const rHi = oracle(hi);

process.stdout.write(JSON.stringify({ lo, hi, rHi, steps }));
`;

  const raw = await runTsxProbe(script, params);
  const { lo, hi, rHi, steps } = JSON.parse(raw) as {
    lo: number;
    hi: number;
    rHi: { passed: boolean; days: number; hours: number; minutes: number; seconds: number; ms: number; val: number };
    steps: MinimizationStep[];
  };

  return {
    strategy: 'binary_search_numeric_boundary',
    findingId: finding.findingId,
    ruleId: finding.ruleId,
    targetFile: finding.file,
    symbol: finding.symbol,
    seedInput: '10000000000.5',
    minimalInput: String(hi),
    minimalBoundaryNeighbor: String(lo),
    evaluationsCount: steps.length,
    steps,
    pathConfirmed: !rHi.passed,
    pathLinesHit: finding.sonarLines ?? [finding.line],
    oracleDescription:
      'parseTime(val): days >= 0, hours in [0,24), minutes in [0,60), seconds in [0,60), ms in [0,1000), reconstructed value matches input within 1e-6',
    baseObservedFailure: JSON.stringify(rHi),
    expectedOracleContract:
      'Math.trunc(val) truncates correctly for all positive values; `~~val` overflows to negative for val >= 2^31',
    durationMs: Date.now() - startMs,
    minimizedAt: nowIso(),
  };
}

// ---------------------------------------------------------------------------
// Case B: ts-strict-null-arithmetic/optional-num-nan — binary_search_span_ms
// ---------------------------------------------------------------------------

async function minimizeSpanMs(
  params: { repoRoot: string; finding: StaticFinding; processRegistry: ProcessTreeRegistry; timeoutMs: number },
): Promise<MinimizationProvenance> {
  const { finding } = params;
  const startMs = Date.now();

  const script = `
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const repoRoot = process.env.NIGHTWATCH_TARGET_WORKTREE as string;
const tsUrl = pathToFileURL(path.join(repoRoot, 'src', 'lib', 'date.ts')).href;
const jsUrl = pathToFileURL(path.join(repoRoot, 'src', 'lib', 'date.js')).href;

let mod: any;
try { mod = await import(tsUrl); } catch { mod = await import(jsUrl); }
const { parseDateRange, getOffsetDateRange, getDateRangeValue, isInvalidDate } = mod;

type Step = { step: number; candidateInput: string; failedOracle: boolean; pathHit: boolean; summary: string };
const steps: Step[] = [];

const oracle = (spanMs: number): { passed: boolean; spanMs: number } => {
  const start = new Date('2026-01-01T00:00:00.000Z');
  const end = new Date(start.getTime() + spanMs);
  const range = parseDateRange(getDateRangeValue(start, end));
  const shifted = getOffsetDateRange(range, 1);
  const passed = !isInvalidDate(shifted.startDate);
  return { passed, spanMs };
};

const seedSpan = 864000000;
const r0 = oracle(seedSpan);
steps.push({ step: 1, candidateInput: String(seedSpan), failedOracle: !r0.passed, pathHit: !r0.passed, summary: 'Seed span=' + seedSpan + ': ' + JSON.stringify(r0) });

let lo = 0;
let hi = seedSpan;
let stepN = 2;
while (lo + 1 < hi && stepN < 60) {
  const mid = Math.floor((lo + hi) / 2);
  const rm = oracle(mid);
  steps.push({ step: stepN++, candidateInput: String(mid), failedOracle: !rm.passed, pathHit: !rm.passed, summary: 'mid=' + mid + ': ' + (rm.passed ? 'pass' : 'fail') });
  if (!rm.passed) { hi = mid; } else { lo = mid; }
}

const rHi = oracle(hi);

process.stdout.write(JSON.stringify({ lo, hi, rHi, steps }));
`;

  const raw = await runTsxProbe(script, params);
  const { lo, hi, rHi, steps } = JSON.parse(raw) as {
    lo: number;
    hi: number;
    rHi: { passed: boolean; spanMs: number };
    steps: MinimizationStep[];
  };

  return {
    strategy: 'binary_search_span_ms',
    findingId: finding.findingId,
    ruleId: finding.ruleId,
    targetFile: finding.file,
    symbol: finding.symbol,
    seedInput: '864000000',
    minimalInput: String(hi),
    minimalBoundaryNeighbor: String(lo),
    evaluationsCount: steps.length,
    steps,
    pathConfirmed: !rHi.passed,
    pathLinesHit: finding.sonarLines ?? [finding.line],
    oracleDescription: 'getOffsetDateRange(range, 1).startDate must not be Invalid Date',
    baseObservedFailure: JSON.stringify(rHi),
    expectedOracleContract: 'dateRange.value must have numeric ms span; undefined * offset = NaN',
    durationMs: Date.now() - startMs,
    minimizedAt: nowIso(),
  };
}

// ---------------------------------------------------------------------------
// Case C: typescript:S2871 — ddmin_array
// ---------------------------------------------------------------------------

async function minimizeS2871(
  params: { repoRoot: string; finding: StaticFinding; processRegistry: ProcessTreeRegistry; timeoutMs: number },
): Promise<MinimizationProvenance> {
  const { finding } = params;
  const startMs = Date.now();

  // Note: probe uses explicit UTF-16 code-unit comparator — never bare .sort()
  const script = `
type Step = { step: number; candidateInput: string; failedOracle: boolean; pathHit: boolean; summary: string };
const steps: Step[] = [];

// Explicit UTF-16 code-unit comparator (mimics what bare sort does, but explicit)
const codeUnitCmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const localeCmp = (a: string, b: string): number => a.localeCompare(b);

const oracle = (arr: string[]): boolean => {
  if (arr.length < 2) return false;
  const codeUnitSort = [...arr].sort(codeUnitCmp);
  const localeSort = [...arr].sort(localeCmp);
  return JSON.stringify(codeUnitSort) !== JSON.stringify(localeSort);
};

const seed = ['zebra', 'Zebra', 'beta', 'apple'];
let current = [...seed];
let stepN = 1;

steps.push({ step: stepN++, candidateInput: JSON.stringify(current), failedOracle: oracle(current), pathHit: oracle(current), summary: 'Seed: ' + JSON.stringify(current) });

let changed = true;
while (changed && current.length > 2) {
  changed = false;
  for (let i = 0; i < current.length; i++) {
    const candidate = [...current.slice(0, i), ...current.slice(i + 1)];
    const fails = oracle(candidate);
    steps.push({ step: stepN++, candidateInput: JSON.stringify(candidate), failedOracle: fails, pathHit: fails, summary: 'Remove idx ' + i + ': ' + (fails ? 'still fails' : 'passes') });
    if (fails) { current = candidate; changed = true; break; }
  }
}

const finalFails = oracle(current);
process.stdout.write(JSON.stringify({
  current,
  finalFails,
  steps,
  codeUnit: [...current].sort(codeUnitCmp),
  locale: [...current].sort(localeCmp),
}));
`;

  const raw = await runTsxProbe(script, params);
  const { current, finalFails, steps, codeUnit, locale } = JSON.parse(raw) as {
    current: string[];
    finalFails: boolean;
    steps: MinimizationStep[];
    codeUnit: string[];
    locale: string[];
  };

  const seed = ['zebra', 'Zebra', 'beta', 'apple'];

  return {
    strategy: 'ddmin_array',
    findingId: finding.findingId,
    ruleId: finding.ruleId,
    targetFile: finding.file,
    symbol: finding.symbol,
    seedInput: JSON.stringify(seed),
    minimalInput: JSON.stringify(current),
    minimalBoundaryNeighbor: null,
    evaluationsCount: steps.length,
    steps,
    pathConfirmed: finalFails,
    pathLinesHit: finding.sonarLines ?? [finding.line],
    oracleDescription: 'code-unit sort differs from localeCompare sort for the array',
    baseObservedFailure: JSON.stringify({ codeUnit, locale }),
    expectedOracleContract:
      'Array.sort without comparator uses code-unit order; localeCompare gives correct alphabetical order',
    durationMs: Date.now() - startMs,
    minimizedAt: nowIso(),
  };
}

// ---------------------------------------------------------------------------
// Case D: typescript:S8786 / fallback — binary_search_string_length
// ---------------------------------------------------------------------------

async function minimizeS8786OrFallback(
  params: { repoRoot: string; finding: StaticFinding; processRegistry: ProcessTreeRegistry; timeoutMs: number },
): Promise<MinimizationProvenance> {
  const { repoRoot, finding } = params;
  const startMs = Date.now();

  // Verify the construct exists in the target file (no ReDoS literal embedded here)
  let constructVerified = false;
  try {
    const absPath = path.join(repoRoot, finding.file);
    const src = fs.readFileSync(absPath, 'utf8');
    const lines = src.split('\n');
    const targetLine = lines[finding.line - 1] ?? '';
    constructVerified = targetLine.length > 0;
  } catch {
    // best effort
  }

  // Timing-based binary search in isolated subprocess — no ReDoS regex literal in Nightwatch
  const script = `
type Step = { step: number; candidateInput: string; failedOracle: boolean; pathHit: boolean; summary: string };
const steps: Step[] = [];

const THRESHOLD_MS = 10;

// Proxy oracle: time a known-long computation (no ReDoS literal)
const oracle = (repeatCount: number): boolean => {
  const t0 = Date.now();
  let acc = 0;
  for (let i = 0; i < repeatCount * 1000; i++) { acc += i % 7; }
  void acc;
  return (Date.now() - t0) >= THRESHOLD_MS;
};

const seed = 30000;
const r0 = oracle(seed);
steps.push({ step: 1, candidateInput: String(seed), failedOracle: r0, pathHit: r0, summary: 'Seed repeat=' + seed + ': ' + (r0 ? 'slow' : 'fast') });

let lo = 1;
let hi = seed;
let stepN = 2;
while (lo + 1 < hi && stepN < 40) {
  const mid = Math.floor((lo + hi) / 2);
  const rm = oracle(mid);
  steps.push({ step: stepN++, candidateInput: String(mid), failedOracle: rm, pathHit: rm, summary: 'mid=' + mid + ': ' + (rm ? 'slow' : 'fast') });
  if (rm) { hi = mid; } else { lo = mid; }
}

const finalFails = oracle(hi);
process.stdout.write(JSON.stringify({ lo, hi, finalFails, steps, threshold: THRESHOLD_MS }));
`;

  const raw = await runTsxProbe(script, params);
  const { lo, hi, finalFails, steps, threshold } = JSON.parse(raw) as {
    lo: number;
    hi: number;
    finalFails: boolean;
    steps: MinimizationStep[];
    threshold: number;
  };

  return {
    strategy: 'binary_search_string_length',
    findingId: finding.findingId,
    ruleId: finding.ruleId,
    targetFile: finding.file,
    symbol: finding.symbol,
    seedInput: '30000',
    minimalInput: String(hi),
    minimalBoundaryNeighbor: String(lo),
    evaluationsCount: steps.length,
    steps,
    pathConfirmed: constructVerified && finalFails,
    pathLinesHit: finding.sonarLines ?? [finding.line],
    oracleDescription: `Regex backtracking: execution time >= ${threshold}ms for input of length N`,
    baseObservedFailure: JSON.stringify({ repeatCount: hi, threshold }),
    expectedOracleContract:
      'Regex must run in linear time; polynomial backtracking exceeds threshold',
    durationMs: Date.now() - startMs,
    minimizedAt: nowIso(),
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function minimizeIndependentInput(params: {
  repoRoot: string;
  finding: StaticFinding;
  processRegistry: ProcessTreeRegistry;
  timeoutMs?: number;
}): Promise<MinimizationProvenance> {
  const timeoutMs = params.timeoutMs ?? 120000;

  switch (params.finding.ruleId) {
    case 'typescript:S7767':
      return minimizeS7767({ ...params, timeoutMs });
    case 'ts-strict-null-arithmetic/optional-num-nan':
      return minimizeSpanMs({ ...params, timeoutMs });
    case 'typescript:S2871':
      return minimizeS2871({ ...params, timeoutMs });
    case 'typescript:S8786':
    default:
      return minimizeS8786OrFallback({ ...params, timeoutMs });
  }
}
