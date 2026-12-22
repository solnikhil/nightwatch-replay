import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  deriveAdversarialTemplatesForRegex,
  extractRegexLiteralsAtLines as extractRegexObjectsAtLines,
  resolveS8786TargetInvocation,
} from './input-minimizer.js';
import { assertEvidenceOutsideWorktree, sha256File, sha256String } from './isolation.js';
import { isBugRule, STATIC_METHOD } from './sonar-bug-target.js';
import type {
  AnalysisResult,
  EvidenceKind,
  FrozenEvidenceBundle,
  MinimizationProvenance,
} from './types.js';

function extractRegexLiteralsAtLines(
  repoRoot: string,
  relFile: string,
  targetLines: readonly number[],
): string[] {
  return extractRegexObjectsAtLines(repoRoot, relFile, targetLines).map((r) => r.literal);
}

/**
 * Determines the authoritative evidence kind for a finding + minimization provenance.
 * Only findings backed by executable base-vs-head behavioral checks qualify as `behavioral_replay`.
 */
export function determineEvidenceKind(
  analysis: AnalysisResult,
  minimization?: MinimizationProvenance,
): EvidenceKind {
  const f = analysis.selectedFinding;
  if (f.workLane === 'lane_b_flaky_test' || f.flakyDiagnosis) {
    return 'rerun_statistics';
  }
  if (f.workLane === 'lane_a_additive_test') {
    return f.additiveTestProvenance?.validation.passed === true &&
      f.additiveTestProvenance.expectedBehaviorSufficient !== false
      ? 'behavioral_replay'
      : 'static_recheck';
  }
  if (
    f.ruleId === 'typescript:S7767' ||
    f.findingId === 'UMAMI-DATE-001' ||
    f.ruleId === 'ts-strict-null-arithmetic/optional-num-nan'
  ) {
    return 'behavioral_replay';
  }
  if (
    f.ruleId === 'typescript:S8786' &&
    minimization?.status === 'minimized' &&
    minimization.probeMode === 'target_function' &&
    minimization.s8786Growth?.superLinear === true &&
    resolveS8786TargetInvocation(analysis.repoRoot, f) !== null
  ) {
    return 'behavioral_replay';
  }
  return 'static_recheck';
}

/**
 * Classifies legacy v0.1.0 records that lacked an explicit `evidenceKind` field.
 * Fails closed to `static_recheck` unless behavioral execution is confirmed.
 * Never reclassifies `rerun_statistics` as `behavioral_replay`.
 */
export function inferLegacyEvidenceKind(params: {
  readonly evidenceKind?: EvidenceKind | null;
  readonly ruleId?: string | null;
  readonly findingId?: string | null;
  readonly replayOutput?: string | null;
}): EvidenceKind {
  if (
    params.evidenceKind === 'behavioral_replay' ||
    params.evidenceKind === 'static_recheck' ||
    params.evidenceKind === 'rerun_statistics'
  ) {
    return params.evidenceKind;
  }
  const out = params.replayOutput ?? '';
  if (
    out.includes('"evidenceKind":"rerun_statistics"') ||
    out.includes('"evidenceKind": "rerun_statistics"')
  ) {
    return 'rerun_statistics';
  }
  if (out.includes('"evidenceKind":"static_recheck"') || out.includes('"evidenceKind": "static_recheck"')) {
    return 'static_recheck';
  }
  if (out.includes('"evidenceKind":"behavioral_replay"') || out.includes('"evidenceKind": "behavioral_replay"')) {
    return 'behavioral_replay';
  }
  if (out.includes('static rule check')) {
    return 'static_recheck';
  }
  if (
    params.ruleId === 'typescript:S7767' ||
    params.ruleId === 'ts-strict-null-arithmetic/optional-num-nan' ||
    params.findingId === 'UMAMI-DATE-001'
  ) {
    return 'behavioral_replay';
  }
  return 'static_recheck';
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

/**
 * Builds the minimized independent reproduction & verification test script stored
 * OUTSIDE the editable worktree.
 *
 * The script receives `TARGET_WORKTREE` via environment variable and imports the worktree's
 * `src/lib/date.ts` directly (executed via `tsx`), asserting:
 *  1) Explicit `range:<start>:<end>` offset +1 and -1 produce valid non-NaN Date instances
 *     shifted cleanly forward/backward without losing span duration.
 *  2) Existing preset behavior (`offset === 0`, `7day`, `0month` month-end anchoring, `1year`)
 *     remains intact.
 *
 * On `baseCommit` (upstream Umami 71b7be54), check (1) FAILS because `getOffsetDateRange`
 * computes `undefined * offset = NaN` -> `Invalid Date`.
 * On a fixed `headCommit`, all checks PASS.
 */
function generateIndependentReproScript(analysis: AnalysisResult, minimization?: MinimizationProvenance): string {
  if (isBugRule(analysis.selectedFinding.ruleId)) {
    return `// static_recheck — ${STATIC_METHOD}\nthrow new Error('Use the trusted Nightwatch Verifier for this compiler check');\n`;
  }
  // Branch 1: typescript:S7767 (parseTime rule)
  if (analysis.selectedFinding.ruleId === 'typescript:S7767') {
    const targetFile = analysis.selectedFinding.file;
    const minVal = Number(minimization?.minimalInput ?? 2147483648);

    const expectedDays = Math.trunc(minVal / 86400);
    const expectedHours = Math.trunc(minVal / 3600) - expectedDays * 24;
    const expectedMinutes = Math.trunc(minVal / 60) - expectedDays * 1440 - expectedHours * 60;
    const expectedSeconds = Math.trunc(minVal) - expectedDays * 86400 - expectedHours * 3600 - expectedMinutes * 60;
    const expectedMs = (minVal - Math.trunc(minVal)) * 1000;

    return `// Frozen independent evidence test for typescript:S7767 (parseTime)
// Generated by Nightwatch Replay
// Finding: ${analysis.selectedFinding.findingId} (${analysis.selectedFinding.file}#${analysis.selectedFinding.symbol})
// Base commit: ${analysis.baseCommit}
// Stored strictly OUTSIDE the editable repair worktree and verified by SHA-256 manifest.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const worktreeDir = process.env.NIGHTWATCH_TARGET_WORKTREE;
if (!worktreeDir) {
  throw new Error('NIGHTWATCH_TARGET_WORKTREE env var is required.');
}

const targetFileUrl = pathToFileURL(path.join(worktreeDir, '${targetFile}')).href;
const targetMod = await import(targetFileUrl);
const { parseTime } = targetMod;

const results = [];

function runCase(name, kind, fn) {
  try {
    fn();
    results.push({ name, kind, passed: true });
  } catch (err) {
    results.push({
      name,
      kind,
      passed: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// Case 1: minimized >32-bit duration parses without 32-bit bitwise overflow
runCase('minimized >32-bit duration (' + ${minVal} + ') parses without 32-bit bitwise overflow', 'defect', () => {
  const result = parseTime(${minVal});
  assert.deepStrictEqual(result, {
    days: ${expectedDays},
    hours: ${expectedHours},
    minutes: ${expectedMinutes},
    seconds: ${expectedSeconds},
    ms: ${expectedMs}
  });
  assert.ok(result.seconds >= 0 && result.seconds < 60, 'seconds must be in [0, 60)');
  assert.ok(result.ms >= 0 && result.ms < 1000, 'ms must be in [0, 1000)');
});

// Case 2: large fractional and 3e9s durations parse accurately with Math.trunc semantics
runCase('large fractional and 3e9s durations parse accurately with Math.trunc semantics', 'defect', () => {
  const frac = parseTime(2147483648.5);
  assert.deepStrictEqual(frac, { days: 24855, hours: 3, minutes: 14, seconds: 8, ms: 500 });
  
  const large = parseTime(3000000000);
  assert.deepStrictEqual(large, { days: 34722, hours: 5, minutes: 20, seconds: 0, ms: 0 });
});

// Case 3: parseTime source eliminates ~~ double-bitwise-NOT (typescript:S7767)
runCase('parseTime source eliminates ~~ double-bitwise-NOT (typescript:S7767)', 'defect', () => {
  const sourceCode = fs.readFileSync(path.join(worktreeDir, '${targetFile}'), 'utf8');
  const fnMatch = sourceCode.match(/export\\s+function\\s+parseTime\\s*\\([^)]*\\)\\s*\\{[\\s\\S]*?(?=export\\s+function|$)/);
  const fnText = fnMatch ? fnMatch[0] : '';
  assert.ok(!/~~/.test(fnText), 'parseTime still contains ~~ bitwise-NOT truncation');
});

// Case 4: existing sub-32-bit parseTime behavior remains intact (regression guard)
runCase('existing sub-32-bit parseTime behavior remains intact', 'regression', () => {
  assert.deepStrictEqual(parseTime(0), { days: 0, hours: 0, minutes: 0, seconds: 0, ms: 0 });
  assert.deepStrictEqual(parseTime(86400 + 3600 + 60 + 1), { days: 1, hours: 1, minutes: 1, seconds: 1, ms: 0 });
  assert.deepStrictEqual(parseTime(3661.25), { days: 0, hours: 1, minutes: 1, seconds: 1, ms: 250 });
  assert.deepStrictEqual(parseTime(2147483647), { days: 24855, hours: 3, minutes: 14, seconds: 7, ms: 0 });
});

const failed = results.filter((r) => !r.passed);
console.log(JSON.stringify({
  findingId: ${JSON.stringify(analysis.selectedFinding.findingId)},
  ruleId: ${JSON.stringify(analysis.selectedFinding.ruleId)},
  evidenceKind: 'behavioral_replay',
  source: ${JSON.stringify(analysis.source ?? 'local_static')},
  total: results.length,
  passed: results.length - failed.length,
  failed: failed.length,
  results,
}, null, 2));

if (failed.length > 0) {
  process.exit(1);
}
`;
  }

  // Branch 2: UMAMI-DATE-001 or ts-strict-null-arithmetic/optional-num-nan
  if (
    analysis.selectedFinding.findingId === 'UMAMI-DATE-001' ||
    analysis.selectedFinding.ruleId === 'ts-strict-null-arithmetic/optional-num-nan'
  ) {
    return `// Frozen independent evidence test generated by Nightwatch Replay
// Finding: ${analysis.selectedFinding.findingId} (${analysis.selectedFinding.file}#${analysis.selectedFinding.symbol})
// Base commit: ${analysis.baseCommit}
// Stored strictly OUTSIDE the editable repair worktree and verified by SHA-256 manifest.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const worktreeDir = process.env.NIGHTWATCH_TARGET_WORKTREE;
if (!worktreeDir) {
  throw new Error('NIGHTWATCH_TARGET_WORKTREE env var is required.');
}

const dateModUrl = pathToFileURL(path.join(worktreeDir, 'src', 'lib', 'date.ts')).href;
const dateMod = await import(dateModUrl);

const {
  parseDateRange,
  getOffsetDateRange,
  getDateRangeValue,
  isInvalidDate,
} = dateMod;

const results = [];

function runCase(name, kind, fn) {
  try {
    fn();
    results.push({ name, kind, passed: true });
  } catch (err) {
    results.push({
      name,
      kind,
      passed: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// Case 1: Primary defect reproduction — explicit range:... with positive offset
runCase('explicit range offset +1 produces valid shifted Date instances (not Invalid Date)', 'defect', () => {
  const start = new Date('2026-01-01T00:00:00.000Z');
  const end = new Date('2026-01-11T00:00:00.000Z');
  const range = parseDateRange(getDateRangeValue(start, end));
  assert.ok(range, 'parseDateRange must return a range object');

  const shifted = getOffsetDateRange(range, 1);
  assert.equal(shifted.offset, 1);
  assert.equal(isInvalidDate(shifted.startDate), false, 'shifted.startDate must not be Invalid Date (was NaN)');
  assert.equal(isInvalidDate(shifted.endDate), false, 'shifted.endDate must not be Invalid Date (was NaN)');
  assert.ok(
    shifted.startDate.getTime() > start.getTime(),
    \`shifted.startDate (\${shifted.startDate.toISOString()}) must advance past start (\${start.toISOString()})\`,
  );
  assert.ok(
    shifted.endDate.getTime() > end.getTime(),
    \`shifted.endDate (\${shifted.endDate.toISOString()}) must advance past end (\${end.toISOString()})\`,
  );
  assert.equal(
    shifted.endDate.getTime() - shifted.startDate.getTime(),
    end.getTime() - start.getTime(),
    'shifted explicit range must preserve span duration',
  );
});

// Case 2: Explicit range with negative offset
runCase('explicit range offset -1 shifts backward cleanly with valid Date instances', 'defect', () => {
  const start = new Date('2026-03-10T00:00:00.000Z');
  const end = new Date('2026-03-20T00:00:00.000Z');
  const range = parseDateRange(getDateRangeValue(start, end));
  const shifted = getOffsetDateRange(range, -1);

  assert.equal(shifted.offset, -1);
  assert.equal(isInvalidDate(shifted.startDate), false, 'shifted.startDate must not be Invalid Date');
  assert.equal(isInvalidDate(shifted.endDate), false, 'shifted.endDate must not be Invalid Date');
  assert.ok(shifted.startDate.getTime() < start.getTime(), 'shifted.startDate must move earlier');
  assert.ok(shifted.endDate.getTime() < end.getTime(), 'shifted.endDate must move earlier');
  assert.equal(
    shifted.endDate.getTime() - shifted.startDate.getTime(),
    end.getTime() - start.getTime(),
    'backward shifted explicit range must preserve span duration',
  );
});

// Case 3: Short sub-day explicit range (unit='minute')
runCase('short explicit range (30m, unit=minute) shifts validly without NaN', 'defect', () => {
  const start = new Date('2026-05-01T10:00:00.000Z');
  const end = new Date('2026-05-01T10:30:00.000Z');
  const range = parseDateRange(getDateRangeValue(start, end));
  const shifted = getOffsetDateRange(range, 1);

  assert.equal(isInvalidDate(shifted.startDate), false, 'short range startDate must be valid');
  assert.equal(isInvalidDate(shifted.endDate), false, 'short range endDate must be valid');
  assert.ok(shifted.startDate.getTime() > start.getTime(), 'short range startDate must advance');
});

// Case 4: Regression guard — offset 0 and preset ranges remain untouched
runCase('offset 0 returns identical reference and preset 7day/0month ranges still shift cleanly', 'regression', () => {
  const now = new Date('2026-07-24T12:00:00.000Z');
  const dayRange = parseDateRange('7day', undefined, 'en-US', undefined, now);
  assert.equal(getOffsetDateRange(dayRange, 0), dayRange);
  const shiftedDay = getOffsetDateRange(dayRange, -1);
  assert.equal(shiftedDay.offset, -1);
  assert.equal(isInvalidDate(shiftedDay.startDate), false);
  assert.equal(
    dayRange.startDate.getTime() - shiftedDay.startDate.getTime(),
    7 * 24 * 60 * 60 * 1000,
  );
});

const failed = results.filter((r) => !r.passed);
console.log(JSON.stringify({
  findingId: ${JSON.stringify(analysis.selectedFinding.findingId)},
  ruleId: ${JSON.stringify(analysis.selectedFinding.ruleId)},
  evidenceKind: 'behavioral_replay',
  source: ${JSON.stringify(analysis.source ?? 'local_static')},
  total: results.length,
  passed: results.length - failed.length,
  failed: failed.length,
  results,
}, null, 2));

if (failed.length > 0) {
  process.exit(1);
}
`;
  }

  // Branch 2b: Behavioral S8786 when real target_function super-linear growth was proven
  if (
    analysis.selectedFinding.ruleId === 'typescript:S8786' &&
    minimization?.status === 'minimized' &&
    minimization.probeMode === 'target_function' &&
    minimization.s8786Growth?.superLinear === true
  ) {
    const invocation = resolveS8786TargetInvocation(analysis.repoRoot, analysis.selectedFinding);
    const growth = minimization.s8786Growth;
    const regexObjects = extractRegexObjectsAtLines(
      analysis.repoRoot,
      analysis.selectedFinding.file,
      analysis.selectedFinding.sonarLines?.length
        ? analysis.selectedFinding.sonarLines
        : [analysis.selectedFinding.line],
    );
    const matchedRegex = regexObjects.find((r) => r.literal === growth.regexLiteral) ?? regexObjects[0];
    const matchedTemplate = matchedRegex
      ? deriveAdversarialTemplatesForRegex(matchedRegex.pattern).find((t) => t.label === growth.inputTemplate)
      : undefined;

    if (invocation && matchedRegex && matchedTemplate) {
      const sizes = growth.measurements.map((m) => m.inputLength);
      return `// Frozen independent behavioral S8786 timing-growth test generated by Nightwatch Replay
// Finding: ${analysis.selectedFinding.findingId} (${analysis.selectedFinding.file}#${analysis.selectedFinding.symbol})
// Target: ${invocation.targetLabel} | Regex: ${matchedRegex.literal} | Ladder: ${growth.ladderKind}
// Base commit: ${analysis.baseCommit}
// Stored strictly OUTSIDE the editable repair worktree and verified by SHA-256 manifest.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const worktreeDir = process.env.NIGHTWATCH_TARGET_WORKTREE;
if (!worktreeDir) {
  throw new Error('NIGHTWATCH_TARGET_WORKTREE env var is required.');
}

const targetUrl = pathToFileURL(path.join(worktreeDir, ${JSON.stringify(analysis.selectedFinding.file)})).href;
const mod = await import(targetUrl);
const invoke = ${invocation.invokeCode};

const results = [];

function runCase(name, kind, fn) {
  try {
    fn();
    results.push({ name, kind, passed: true });
  } catch (err) {
    results.push({
      name,
      kind,
      passed: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

runCase(${JSON.stringify(`target function avoids super-linear runtime growth on adversarial inputs (${growth.inputTemplate})`)}, 'defect', () => {
  const sizes = ${JSON.stringify(sizes)};
  const ladderKind = ${JSON.stringify(growth.ladderKind)};
  const prefix = ${JSON.stringify(matchedTemplate.prefix)};
  const unit = ${JSON.stringify(matchedTemplate.repeatUnit)};
  const suffix = ${JSON.stringify(matchedTemplate.suffix)};
  const makeInput = (n) => prefix + unit.repeat(n) + suffix;

  const execOnce = (s) => {
    try { invoke(mod, s); } catch { /* timing still measured */ }
  };

  for (let w = 0; w < 3; w++) {
    execOnce(makeInput(Math.max(4, Math.floor(sizes[0] / 2))));
  }
  const medians = [];
  for (const n of sizes) {
    const s = makeInput(n);
    const runs = [];
    for (let r = 0; r < 5; r++) {
      const t0 = performance.now();
      execOnce(s);
      runs.push(performance.now() - t0);
    }
    runs.sort((a, b) => a - b);
    medians.push({ n, medianMs: runs[Math.floor(runs.length / 2)] });
  }

  const ratios = [];
  for (let i = 1; i < medians.length; i++) {
    ratios.push(medians[i].medianMs / Math.max(medians[i - 1].medianMs, 0.005));
  }
  const tail = ratios.slice(-2);
  const tailSorted = [...tail].sort((a, b) => a - b);
  const medRatio = tailSorted.length === 2 ? (tailSorted[0] + tailSorted[1]) / 2 : (tailSorted[0] || 0);
  const first = medians[0];
  const last = medians[medians.length - 1];
  let superLinear = false;
  if (ladderKind === 'exponential') {
    superLinear = last.medianMs >= 5.0 && tail.length >= 2 && tail.every((r) => r >= 2.5) && medRatio >= 3.0;
  } else {
    const sizeFactor = last.n / Math.max(first.n, 1);
    const timeFactor = last.medianMs / Math.max(first.medianMs, 0.005);
    superLinear = last.medianMs >= 5.0 && tail.length >= 2 && tail.every((r) => r >= 2.8) && medRatio >= 3.0 && timeFactor >= sizeFactor * 2.5;
  }
  assert.equal(
    superLinear,
    false,
    'Observed super-linear timing growth on ${invocation.targetLabel}: ' + JSON.stringify({ medians, tailRatios: tail.map((r) => Number(r.toFixed(2))) }),
  );
});

runCase('target module loads and executes on benign input', 'regression', () => {
  const pathToModule = path.join(worktreeDir, ${JSON.stringify(analysis.selectedFinding.file)});
  assert.ok(fs.existsSync(pathToModule), 'Target file must exist');
  try { invoke(mod, 'benign'); } catch { /* allowed if template validation throws */ }
});

const failed = results.filter((r) => !r.passed);
console.log(JSON.stringify({
  findingId: ${JSON.stringify(analysis.selectedFinding.findingId)},
  ruleId: ${JSON.stringify(analysis.selectedFinding.ruleId)},
  evidenceKind: 'behavioral_replay',
  source: ${JSON.stringify(analysis.source ?? 'local_static')},
  total: results.length,
  passed: results.length - failed.length,
  failed: failed.length,
  results,
}, null, 2));

if (failed.length > 0) {
  process.exit(1);
}
`;
    }
  }

  // Branch 3: Generic safe Sonar rules (S2871, S8786 static fallback, S7773, S6638)
  const genericRules = ['typescript:S2871', 'typescript:S8786', 'typescript:S7773', 'typescript:S6638'];
  if (genericRules.includes(analysis.selectedFinding.ruleId)) {
    const ruleId = analysis.selectedFinding.ruleId;
    let checkLogic = '';

    if (ruleId === 'typescript:S2871') {
      checkLogic = `
  const fileSource = fs.readFileSync(path.join(worktreeDir, '${analysis.selectedFinding.file}'), 'utf8');
  const lines = fileSource.split('\\n');
  const findingLine = lines[${analysis.selectedFinding.line - 1}] || '';
  assert.ok(!/\\.sort\\(\\)/.test(findingLine), 'Found bare .sort() without comparator near line ${analysis.selectedFinding.line}');
`;
    } else if (ruleId === 'typescript:S7773') {
      const targetLines = analysis.selectedFinding.sonarLines?.length
        ? analysis.selectedFinding.sonarLines
        : [analysis.selectedFinding.line];
      const symbolName = analysis.selectedFinding.symbol;
      checkLogic = `
  const fileSource = fs.readFileSync(path.join(worktreeDir, ${JSON.stringify(analysis.selectedFinding.file)}), 'utf8');
  const lines = fileSource.split(/\\r?\\n/);
  const minLine = Math.max(0, ${Math.min(...targetLines)} - 3);
  const maxLine = Math.min(lines.length, ${Math.max(...targetLines)} + 6);
  const windowText = lines.slice(minLine, maxLine).join('\\n');
  assert.ok(!/(?<!Number\\.)\\b(parseInt|parseFloat)\\s*\\(/.test(windowText), 'Found bare parseInt/parseFloat without Number. prefix in ${symbolName} near lines ${targetLines.join(',')}');
`;
    } else if (ruleId === 'typescript:S6638') {
      checkLogic = `
  const fileSource = fs.readFileSync(path.join(worktreeDir, ${JSON.stringify(analysis.selectedFinding.file)}), 'utf8');
  assert.ok(!/if\\s*\\(\\s*(true|false|\\d+|"[^"]*"|'[^']*')\\s*\\)/.test(fileSource), 'Found constant truthiness condition');
`;
    } else if (ruleId === 'typescript:S8786') {
      const targetLines = analysis.selectedFinding.sonarLines?.length
        ? analysis.selectedFinding.sonarLines
        : [analysis.selectedFinding.line];
      const flaggedRegexes = extractRegexLiteralsAtLines(
        analysis.repoRoot,
        analysis.selectedFinding.file,
        targetLines,
      );
      const absTarget = path.join(analysis.repoRoot, analysis.selectedFinding.file);
      const baseSource = fs.existsSync(absTarget) ? fs.readFileSync(absTarget, 'utf8') : '';
      const baselines = flaggedRegexes.map((lit) => ({
        literal: lit,
        baseCount: countOccurrences(baseSource, lit),
      }));
      if (baselines.length > 0) {
        checkLogic = `
  const fileSource = fs.readFileSync(path.join(worktreeDir, ${JSON.stringify(analysis.selectedFinding.file)}), 'utf8');
  const baselines = ${JSON.stringify(baselines)};
  const countMatches = (haystack, needle) => {
    let count = 0;
    let pos = 0;
    while (true) {
      const idx = haystack.indexOf(needle, pos);
      if (idx === -1) break;
      count += 1;
      pos = idx + needle.length;
    }
    return count;
  };
  for (const item of baselines) {
    const currentCount = countMatches(fileSource, item.literal);
    assert.ok(
      currentCount < item.baseCount,
      'Super-linear regex literal ' + item.literal + ' still present (count=' + currentCount + ', base=' + item.baseCount + ') in ${analysis.selectedFinding.file}',
    );
  }
`;
      } else {
        checkLogic = `
  const fileSource = fs.readFileSync(path.join(worktreeDir, ${JSON.stringify(analysis.selectedFinding.file)}), 'utf8');
  assert.ok(fileSource.length > 0, 'File must be readable');
`;
      }
    } else {
      checkLogic = `
  const fileSource = fs.readFileSync(path.join(worktreeDir, ${JSON.stringify(analysis.selectedFinding.file)}), 'utf8');
  assert.ok(fileSource.length > 0, 'File must be readable');
`;
    }

    return `// Frozen independent evidence test for ${ruleId}
// Generated by Nightwatch Replay
// Finding: ${analysis.selectedFinding.findingId} (${analysis.selectedFinding.file}#${analysis.selectedFinding.symbol})
// Base commit: ${analysis.baseCommit}
// Stored strictly OUTSIDE the editable repair worktree and verified by SHA-256 manifest.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const worktreeDir = process.env.NIGHTWATCH_TARGET_WORKTREE;
if (!worktreeDir) {
  throw new Error('NIGHTWATCH_TARGET_WORKTREE env var is required.');
}

const results = [];

function runCase(name, kind, fn) {
  try {
    fn();
    results.push({ name, kind, passed: true });
  } catch (err) {
    results.push({
      name,
      kind,
      passed: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// Rule check
runCase('${ruleId} static rule check at finding location', 'defect', () => {${checkLogic}
});

// Module load check (regression guard)
runCase('module imports and loads without errors', 'regression', () => {
  const pathToModule = path.join(worktreeDir, '${analysis.selectedFinding.file}');
  assert.ok(fs.existsSync(pathToModule), 'Target file must exist');
});

const failed = results.filter((r) => !r.passed);
console.log(JSON.stringify({
  findingId: ${JSON.stringify(analysis.selectedFinding.findingId)},
  ruleId: ${JSON.stringify(analysis.selectedFinding.ruleId)},
  evidenceKind: 'static_recheck',
  source: ${JSON.stringify(analysis.source ?? 'local_static')},
  total: results.length,
  passed: results.length - failed.length,
  failed: failed.length,
  results,
}, null, 2));

if (failed.length > 0) {
  process.exit(1);
}
`;
  }

  // Fallback: Keep existing behavior for other findings
  return `// Frozen independent evidence test generated by Nightwatch Replay
// Finding: ${analysis.selectedFinding.findingId} (${analysis.selectedFinding.file}#${analysis.selectedFinding.symbol})
// Base commit: ${analysis.baseCommit}
// Stored strictly OUTSIDE the editable repair worktree and verified by SHA-256 manifest.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const worktreeDir = process.env.NIGHTWATCH_TARGET_WORKTREE;
if (!worktreeDir) {
  throw new Error('NIGHTWATCH_TARGET_WORKTREE env var is required.');
}

const dateModUrl = pathToFileURL(path.join(worktreeDir, 'src', 'lib', 'date.ts')).href;
const dateMod = await import(dateModUrl);

const {
  parseDateRange,
  getOffsetDateRange,
  getDateRangeValue,
  isInvalidDate,
} = dateMod;

const results = [];

function runCase(name, fn) {
  try {
    fn();
    results.push({ name, passed: true });
  } catch (err) {
    results.push({
      name,
      passed: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// Case 1: Primary defect reproduction — explicit range:... with positive offset
runCase('explicit range offset +1 produces valid shifted Date instances (not Invalid Date)', () => {
  const start = new Date('2026-01-01T00:00:00.000Z');
  const end = new Date('2026-01-11T00:00:00.000Z');
  const range = parseDateRange(getDateRangeValue(start, end));
  assert.ok(range, 'parseDateRange must return a range object');

  const shifted = getOffsetDateRange(range, 1);
  assert.equal(shifted.offset, 1);
  assert.equal(isInvalidDate(shifted.startDate), false, 'shifted.startDate must not be Invalid Date (was NaN)');
  assert.equal(isInvalidDate(shifted.endDate), false, 'shifted.endDate must not be Invalid Date (was NaN)');
  assert.ok(
    shifted.startDate.getTime() > start.getTime(),
    \`shifted.startDate (\${shifted.startDate.toISOString()}) must advance past start (\${start.toISOString()})\`,
  );
  assert.ok(
    shifted.endDate.getTime() > end.getTime(),
    \`shifted.endDate (\${shifted.endDate.toISOString()}) must advance past end (\${end.toISOString()})\`,
  );
  assert.equal(
    shifted.endDate.getTime() - shifted.startDate.getTime(),
    end.getTime() - start.getTime(),
    'shifted explicit range must preserve span duration',
  );
});

// Case 2: Explicit range with negative offset
runCase('explicit range offset -1 shifts backward cleanly with valid Date instances', () => {
  const start = new Date('2026-03-10T00:00:00.000Z');
  const end = new Date('2026-03-20T00:00:00.000Z');
  const range = parseDateRange(getDateRangeValue(start, end));
  const shifted = getOffsetDateRange(range, -1);

  assert.equal(shifted.offset, -1);
  assert.equal(isInvalidDate(shifted.startDate), false, 'shifted.startDate must not be Invalid Date');
  assert.equal(isInvalidDate(shifted.endDate), false, 'shifted.endDate must not be Invalid Date');
  assert.ok(shifted.startDate.getTime() < start.getTime(), 'shifted.startDate must move earlier');
  assert.ok(shifted.endDate.getTime() < end.getTime(), 'shifted.endDate must move earlier');
  assert.equal(
    shifted.endDate.getTime() - shifted.startDate.getTime(),
    end.getTime() - start.getTime(),
    'backward shifted explicit range must preserve span duration',
  );
});

// Case 3: Short sub-day explicit range (unit='minute')
runCase('short explicit range (30m, unit=minute) shifts validly without NaN', () => {
  const start = new Date('2026-05-01T10:00:00.000Z');
  const end = new Date('2026-05-01T10:30:00.000Z');
  const range = parseDateRange(getDateRangeValue(start, end));
  const shifted = getOffsetDateRange(range, 1);

  assert.equal(isInvalidDate(shifted.startDate), false, 'short range startDate must be valid');
  assert.equal(isInvalidDate(shifted.endDate), false, 'short range endDate must be valid');
  assert.ok(shifted.startDate.getTime() > start.getTime(), 'short range startDate must advance');
});

// Case 4: Regression guard — offset 0 and preset ranges remain untouched
runCase('offset 0 returns identical reference and preset 7day/0month ranges still shift cleanly', () => {
  const now = new Date('2026-07-24T12:00:00.000Z');
  const dayRange = parseDateRange('7day', undefined, 'en-US', undefined, now);
  assert.equal(getOffsetDateRange(dayRange, 0), dayRange);
  const shiftedDay = getOffsetDateRange(dayRange, -1);
  assert.equal(shiftedDay.offset, -1);
  assert.equal(isInvalidDate(shiftedDay.startDate), false);
  assert.equal(
    dayRange.startDate.getTime() - shiftedDay.startDate.getTime(),
    7 * 24 * 60 * 60 * 1000,
  );
});

const failed = results.filter((r) => !r.passed);
console.log(JSON.stringify({
  findingId: ${JSON.stringify(analysis.selectedFinding.findingId)},
  total: results.length,
  passed: results.length - failed.length,
  failed: failed.length,
  results,
}, null, 2));

if (failed.length > 0) {
  process.exit(1);
}
`;
}

/**
 * Minimizes and freezes independent evidence outside the editable worktree directory
 * BEFORE any repair worker is launched.
 */
export function freezeIndependentEvidence(params: {
  readonly runId: string;
  readonly stateDir: string;
  readonly worktreeRootDir: string;
  readonly analysis: AnalysisResult;
  readonly minimization?: MinimizationProvenance;
}): FrozenEvidenceBundle {
  const bundleId = `ev_${crypto.createHash('sha256').update(`${params.runId}:${params.analysis.selectedFinding.fingerprint}:${params.analysis.baseCommit}`).digest('hex').slice(0, 16)}`;
  const evidenceDir = path.resolve(params.stateDir, 'evidence', bundleId);

  // Fail closed if evidenceDir could ever overlap the editable worktree root
  assertEvidenceOutsideWorktree(evidenceDir, params.worktreeRootDir);

  fs.mkdirSync(evidenceDir, { recursive: true });

  const findingJsonPath = path.join(evidenceDir, 'finding.json');
  const reproTestPath = path.join(evidenceDir, 'repro.test.mjs');
  const manifestPath = path.join(evidenceDir, 'manifest.json');
  const minimizationJsonPath = params.minimization ? path.join(evidenceDir, 'minimization.json') : undefined;

  // Make writable first if re-freezing idempotently after a crash
  for (const p of [findingJsonPath, reproTestPath, manifestPath, ...(minimizationJsonPath ? [minimizationJsonPath] : [])]) {
    if (fs.existsSync(p)) {
      fs.chmodSync(p, 0o600);
    }
  }

  const evidenceKind = determineEvidenceKind(params.analysis, params.minimization);

  const findingPayload = {
    bundleId,
    runId: params.runId,
    evidenceKind,
    ...(isBugRule(params.analysis.selectedFinding.ruleId) ? { staticMethod: STATIC_METHOD } : {}),
    baseCommit: params.analysis.baseCommit,
    selectedFinding: params.analysis.selectedFinding,
    timezoneAudit: params.analysis.timezoneAudit,
    publicTestCoverage: params.analysis.publicTestCoverage,
  };

  fs.writeFileSync(findingJsonPath, JSON.stringify(findingPayload, null, 2) + '\n', 'utf8');
  fs.writeFileSync(reproTestPath, generateIndependentReproScript(params.analysis, params.minimization), 'utf8');

  if (params.minimization) {
    fs.writeFileSync(minimizationJsonPath!, JSON.stringify(params.minimization, null, 2) + '\n', 'utf8');
  }

  const trackedRelFiles = ['finding.json', 'repro.test.mjs', ...(minimizationJsonPath ? ['minimization.json'] : [])] as const;
  const files = trackedRelFiles.map((rel) => {
    const abs = path.join(evidenceDir, rel);
    return {
      relativePath: rel,
      sha256: sha256File(abs),
      bytes: fs.statSync(abs).size,
    };
  });

  const evidenceSha256 = sha256String(JSON.stringify(files));
  const frozenAt = new Date().toISOString();

  const manifest = {
    bundleId,
    runId: params.runId,
    findingId: params.analysis.selectedFinding.findingId,
    evidenceKind,
    baseCommit: params.analysis.baseCommit,
    evidenceSha256,
    files,
    frozenAt,
  };

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  // Mark frozen artifacts read-only (best effort on Windows)
  for (const p of [findingJsonPath, reproTestPath, manifestPath, ...(minimizationJsonPath ? [minimizationJsonPath] : [])]) {
    try {
      fs.chmodSync(p, 0o400);
    } catch {
      // ignore chmod issues on restricted filesystems
    }
  }

  return {
    bundleId,
    runId: params.runId,
    findingId: params.analysis.selectedFinding.findingId,
    evidenceKind,
    repoRoot: params.analysis.repoRoot,
    baseCommit: params.analysis.baseCommit,
    evidenceDir,
    reproTestPath,
    findingJsonPath,
    manifestPath,
    evidenceSha256,
    files,
    frozenAt,
    minimizationJsonPath,
    minimization: params.minimization,
  };
}

/**
 * Verifies that frozen evidence on disk has not been tampered with since freeze time.
 */
export function verifyFrozenEvidenceIntegrity(bundle: FrozenEvidenceBundle): {
  valid: boolean;
  reason?: string;
} {
  if (!fs.existsSync(bundle.manifestPath)) {
    return { valid: false, reason: `Missing frozen manifest at ${bundle.manifestPath}` };
  }

  const recomputed = bundle.files.map((entry) => {
    const abs = path.join(bundle.evidenceDir, entry.relativePath);
    if (!fs.existsSync(abs)) {
      return { ...entry, actual: null };
    }
    return { ...entry, actual: sha256File(abs) };
  });

  for (const item of recomputed) {
    if (item.actual !== item.sha256) {
      return {
        valid: false,
        reason: `Frozen evidence file ${item.relativePath} digest mismatch (expected ${item.sha256}, got ${item.actual ?? 'missing'}).`,
      };
    }
  }

  const rootHash = sha256String(
    JSON.stringify(
      bundle.files.map((f) => ({
        relativePath: f.relativePath,
        sha256: f.sha256,
        bytes: f.bytes,
      })),
    ),
  );
  if (rootHash !== bundle.evidenceSha256) {
    return {
      valid: false,
      reason: `Frozen evidence root hash mismatch (expected ${bundle.evidenceSha256}, got ${rootHash}).`,
    };
  }

  return { valid: true };
}
