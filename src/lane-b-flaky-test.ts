/**
 * src/lane-b-flaky-test.ts
 * Lane B: Flaky test detection (isolated reruns by timezone),
 * statistical classification, root-cause diagnosis (assertions, shared state, timers,
 * order dependence, environment dependence), diagnosis-only vs source/setup repair gating,
 * and `rerun_statistics` evidence freezing/verification.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertEvidenceOutsideWorktree,
  assertWorkerEnvFailClosed,
  buildIsolatedWorkerEnv,
  redactSecrets,
  sha256File,
  sha256String,
} from './isolation.js';
import type { VitestJsonReport } from './lane-a-additive-test.js';
import type {
  AnalysisResult,
  FlakyClassification,
  FlakyDetectionResult,
  FlakyDiagnosisResult,
  FlakyRerunTrial,
  FlakyRootCauseLocation,
  FlakyStatisticalRule,
  FlakyTzVariantResult,
  FrozenEvidenceBundle,
  RerunStatisticsEvidence,
  StaticFinding,
} from './types.js';
import { ProcessTreeRegistry, terminateProcessTree } from './win-process-tree.js';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULT_FLAKY_DETECTION_RUNS = 20;
export const DEFAULT_FLAKY_CANDIDATE_RERUNS = 20;
export const DEFAULT_FLAKY_TZ_VARIANTS: readonly string[] = [
  'Asia/Kolkata',
  'America/New_York',
] as const;

export const DEFAULT_UMAMI_FLAKY_CANDIDATE_SUITES: readonly string[] = [
  'src/tracker/index.test.ts',
  'src/tracker/popstate.test.ts',
  'src/tracker/popstate-hash.test.ts',
  'src/lib/date.test.ts',
  'src/lib/two-factor/rate-limit.test.ts',
  'src/lib/two-factor/totp.test.ts',
] as const;

export const DEFAULT_FLAKY_STATISTICAL_RULE: FlakyStatisticalRule = {
  ruleName: 'min_2_fail_2_pass_wilson_95',
  description:
    'Classified flaky iff failedRuns >= 2 and passedRuns >= 2 out of N isolated runs in the same timezone (two-sided 95% Wilson score interval strictly excludes 0 and 1 for sufficient N).',
  minFailures: 2,
  minPasses: 2,
  confidenceLevel: 0.95,
};

// ---------------------------------------------------------------------------
// Statistical helpers (Wilson 95% CI, binomial p-value, Clopper-Pearson upper bound)
// ---------------------------------------------------------------------------

/**
 * Computes the 95% Wilson score confidence interval for a binomial proportion k / n.
 */
export function computeWilsonCi95(failures: number, runs: number): readonly [number, number] {
  if (runs <= 0) return [0, 0];
  const z = 1.959963984540054;
  const p = failures / runs;
  const z2 = z * z;
  const denom = 1 + z2 / runs;
  const center = (p + z2 / (2 * runs)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * runs)) / runs)) / denom;
  const lo = Math.max(0, Number((center - margin).toFixed(4)));
  const hi = Math.min(1, Number((center + margin).toFixed(4)));
  return [lo, hi];
}

export function classifyFlakyCounts(
  passedRuns: number,
  failedRuns: number,
  rule: FlakyStatisticalRule = DEFAULT_FLAKY_STATISTICAL_RULE,
): FlakyClassification {
  const total = passedRuns + failedRuns;
  if (total <= 0) return 'inconclusive';
  if (failedRuns === 0) return 'consistently_passing';
  if (passedRuns === 0) return 'consistently_failing';
  if (failedRuns >= rule.minFailures && passedRuns >= rule.minPasses) {
    return 'flaky';
  }
  return 'inconclusive';
}

/**
 * Builds `rerun_statistics` evidence comparing base flake rate vs candidate rerun rate.
 * Uses Clopper-Pearson 95% upper bound `1 - 0.05^(1/M)` when candidate has 0 failures,
 * and exact binomial p-value `(1 - p_base)^M` of observing 0 failures under the base rate.
 */
export function buildRerunStatisticsEvidence(params: {
  readonly detection: FlakyDetectionResult;
  readonly diagnosis: FlakyDiagnosisResult;
  readonly candidateRuns: number;
  readonly candidateFailures: number;
  readonly diagnosisOnly: boolean;
}): RerunStatisticsEvidence {
  const { detection, diagnosis, candidateRuns, candidateFailures, diagnosisOnly } = params;
  const hasCandidate = !diagnosisOnly && candidateRuns > 0;
  const candidateFlakeRate = hasCandidate
    ? Number((candidateFailures / candidateRuns).toFixed(4))
    : null;
  const zeroFailureUpperBound95 =
    hasCandidate && candidateFailures === 0
      ? Number((1 - Math.pow(0.05, 1 / candidateRuns)).toFixed(4))
      : null;
  const pValueUnderBaseRate =
    hasCandidate && candidateFailures === 0 && detection.flakeRate > 0
      ? Number(Math.pow(1 - detection.flakeRate, candidateRuns).toFixed(6))
      : null;
  const confidenceReduction =
    pValueUnderBaseRate === null ? null : Number((1 - pValueUnderBaseRate).toFixed(6));

  return {
    evidenceKind: 'rerun_statistics',
    suiteFile: detection.suiteFile,
    ...(detection.tz !== 'UTC' ? { timezone: detection.tz } : {}),
    baseRuns: detection.runs,
    baseFailures: detection.failedRuns,
    baseFlakeRate: detection.flakeRate,
    baseWilsonCi95: detection.wilsonCi95,
    candidateRuns: hasCandidate ? candidateRuns : 0,
    candidateFailures: hasCandidate ? candidateFailures : 0,
    candidateFlakeRate,
    confidenceLevel: detection.statisticalRule.confidenceLevel,
    zeroFailureUpperBound95,
    pValueUnderBaseRate,
    confidenceReduction,
    diagnosisOnly,
    diagnosis,
    statisticalRule: detection.statisticalRule,
  };
}

// ---------------------------------------------------------------------------
// Vitest isolated single-trial executor
// ---------------------------------------------------------------------------

function resolveVitestCliPath(repoRoot: string): string | null {
  const repoVitest = path.join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');
  if (fs.existsSync(repoVitest)) return repoVitest;
  const localVitest = path.join(PACKAGE_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
  if (fs.existsSync(localVitest)) return localVitest;
  return null;
}

function extractFailuresFromVitestJson(report: VitestJsonReport | null): {
  readonly failingTests: string[];
  readonly failingAssertions: string[];
} {
  if (!report?.testResults) {
    return { failingTests: [], failingAssertions: [] };
  }
  const tests: string[] = [];
  const assertions: string[] = [];
  for (const fileRes of report.testResults) {
    for (const a of fileRes.assertionResults ?? []) {
      if (a.status !== 'failed') continue;
      const name = a.fullName || a.title || 'unnamed test';
      tests.push(name);
      for (const msg of a.failureMessages ?? []) {
        const firstLine = redactSecrets(msg).split(/\r?\n/).find((l) => l.trim().length > 0);
        if (firstLine) {
          assertions.push(firstLine.trim().slice(0, 260));
        }
      }
    }
    if (fileRes.status === 'failed' && fileRes.message && tests.length === 0) {
      assertions.push(redactSecrets(fileRes.message).slice(0, 260));
    }
  }
  return { failingTests: tests, failingAssertions: assertions };
}

export interface SingleSuiteRunOptions {
  readonly repoRoot: string;
  readonly suiteFile: string;
  readonly tz: string;
  readonly shuffleSeed?: number | null;
  readonly processRegistry: ProcessTreeRegistry;
  readonly timeoutMs?: number;
}

export async function runSingleIsolatedSuiteTrial(
  options: SingleSuiteRunOptions,
): Promise<Omit<FlakyRerunTrial, 'runIndex'>> {
  const vitestCli = resolveVitestCliPath(options.repoRoot);
  if (!vitestCli) {
    return {
      tz: options.tz,
      shuffleSeed: options.shuffleSeed ?? null,
      passed: false,
      exitCode: 127,
      durationMs: 0,
      failingTests: [],
      failingAssertions: ['Vitest CLI not available'],
      errorExcerpt: 'Vitest CLI not available in repoRoot or harness.',
    };
  }

  const outJsonPath = path.join(
    os.tmpdir(),
    `nw-flaky-trial-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.json`,
  );
  const env = buildIsolatedWorkerEnv(process.env, { TZ: options.tz, NODE_ENV: 'test' });
  assertWorkerEnvFailClosed(env);

  const args = [
    vitestCli,
    'run',
    options.suiteFile,
    '--reporter=json',
    `--outputFile=${outJsonPath}`,
    '--no-color',
  ];
  if (typeof options.shuffleSeed === 'number') {
    args.push('--sequence.shuffle', `--sequence.seed=${options.shuffleSeed}`);
  }

  const timeoutMs = options.timeoutMs ?? 90_000;
  const startMs = Date.now();

  try {
    const run = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, args, {
        cwd: options.repoRoot,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      options.processRegistry.register(child);
      let stdout = '';
      let stderr = '';
      let done = false;

      child.stdout?.on('data', (c: Buffer) => {
        stdout += c.toString('utf8');
      });
      child.stderr?.on('data', (c: Buffer) => {
        stderr += c.toString('utf8');
      });

      const timer = setTimeout(async () => {
        stderr += `\n[nightwatch] flaky trial timed out after ${timeoutMs}ms`;
        if (child.pid !== undefined) {
          await terminateProcessTree(child.pid, { reason: 'lane-b-trial-timeout' });
        }
      }, timeoutMs);

      const finish = (code: number | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (child.pid !== undefined) {
          options.processRegistry.unregister(child.pid);
        }
        resolve({ exitCode: code ?? -1, stdout: redactSecrets(stdout), stderr: redactSecrets(stderr) });
      };

      child.on('error', (err) => {
        stderr += `\nspawn error: ${err.message}`;
        finish(-1);
      });
      child.on('close', (code) => finish(code));
    });

    let report: VitestJsonReport | null = null;
    if (fs.existsSync(outJsonPath)) {
      try {
        report = JSON.parse(fs.readFileSync(outJsonPath, 'utf8')) as VitestJsonReport;
      } catch {
        report = null;
      }
    }
    const { failingTests, failingAssertions } = extractFailuresFromVitestJson(report);
    const passed = run.exitCode === 0 && (report ? report.numFailedTests === 0 : true);
    const combinedErr = `${run.stderr}\n${run.stdout}`.trim();

    return {
      tz: options.tz,
      shuffleSeed: options.shuffleSeed ?? null,
      passed,
      exitCode: run.exitCode,
      durationMs: Date.now() - startMs,
      failingTests,
      failingAssertions,
      errorExcerpt: passed ? null : (failingAssertions[0] ?? combinedErr.slice(-300) ?? 'Trial failed'),
    };
  } finally {
    try {
      if (fs.existsSync(outJsonPath)) fs.unlinkSync(outJsonPath);
    } catch {
      // best-effort cleanup
    }
  }
}

// ---------------------------------------------------------------------------
// Step 1: Detect flaky suites (N isolated TZ=UTC runs + optional TZ variants)
// ---------------------------------------------------------------------------

export interface DetectFlakySuiteOptions {
  readonly repoRoot: string;
  readonly baseCommit: string;
  readonly suiteFile: string;
  readonly runs?: number;
  readonly tz?: string;
  readonly tzVariants?: readonly string[];
  readonly statisticalRule?: FlakyStatisticalRule;
  readonly processRegistry: ProcessTreeRegistry;
  readonly timeoutMs?: number;
  /** Optional injectable trial runner for deterministic unit tests. */
  readonly trialRunner?: (opts: SingleSuiteRunOptions) => Promise<Omit<FlakyRerunTrial, 'runIndex'>>;
}

export async function detectFlakySuite(
  options: DetectFlakySuiteOptions,
): Promise<FlakyDetectionResult> {
  const runs = Math.max(1, options.runs ?? DEFAULT_FLAKY_DETECTION_RUNS);
  const tz = options.tz ?? 'UTC';
  const tzVariants = options.tzVariants ?? DEFAULT_FLAKY_TZ_VARIANTS;
  const rule = options.statisticalRule ?? DEFAULT_FLAKY_STATISTICAL_RULE;
  const runner = options.trialRunner ?? runSingleIsolatedSuiteTrial;

  const trials: FlakyRerunTrial[] = [];
  for (let i = 1; i <= runs; i++) {
    const res = await runner({
      repoRoot: options.repoRoot,
      suiteFile: options.suiteFile,
      tz,
      shuffleSeed: null,
      processRegistry: options.processRegistry,
      timeoutMs: options.timeoutMs,
    });
    trials.push({ runIndex: i, ...res });
  }

  const tzVariantResults: FlakyTzVariantResult[] = [];
  for (const variantTz of tzVariants) {
    const vRes = await runner({
      repoRoot: options.repoRoot,
      suiteFile: options.suiteFile,
      tz: variantTz,
      shuffleSeed: null,
      processRegistry: options.processRegistry,
      timeoutMs: options.timeoutMs,
    });
    tzVariantResults.push({
      tz: variantTz,
      passed: vRes.passed,
      exitCode: vRes.exitCode,
      durationMs: vRes.durationMs,
      failingTests: vRes.failingTests,
      failingAssertions: vRes.failingAssertions,
    });
  }

  const passedRuns = trials.filter((t) => t.passed).length;
  const failedRuns = trials.length - passedRuns;
  const flakeRate = Number((failedRuns / trials.length).toFixed(4));
  const wilsonCi95 = computeWilsonCi95(failedRuns, trials.length);
  const classification = classifyFlakyCounts(passedRuns, failedRuns, rule);

  const failingTestNames = Array.from(new Set(trials.flatMap((t) => t.failingTests)));
  const failingAssertions = Array.from(new Set(trials.flatMap((t) => t.failingAssertions)));
  const durations = trials.map((t) => t.durationMs);
  const meanDurationMs = Math.round(durations.reduce((a, b) => a + b, 0) / Math.max(1, durations.length));

  return {
    suiteFile: options.suiteFile.replaceAll('\\', '/'),
    repoRoot: path.resolve(options.repoRoot),
    baseCommit: options.baseCommit,
    tz,
    tzVariantsChecked: tzVariants,
    runs: trials.length,
    passedRuns,
    failedRuns,
    flakeRate,
    wilsonCi95,
    classification,
    statisticalRule: rule,
    failingTestNames,
    failingAssertions,
    meanDurationMs,
    minDurationMs: Math.min(...durations),
    maxDurationMs: Math.max(...durations),
    trials,
    tzVariantResults,
    detectedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Step 2: Diagnose flaky test (shared state, timers, order, environment, root-cause location)
// ---------------------------------------------------------------------------

function scanTextSignals(
  content: string,
  patterns: readonly { readonly label: string; readonly re: RegExp }[],
): string[] {
  const found: string[] = [];
  for (const p of patterns) {
    if (p.re.test(content)) {
      found.push(p.label);
    }
  }
  return found;
}

const SHARED_STATE_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: 'addEventListener_without_matching_remove', re: /addEventListener\s*\(/ },
  { label: 'window_global_mutation', re: /\bwindow\.\w+\s*=/ },
  { label: 'document_defineProperty', re: /Object\.definePropert(?:y|ies)\s*\(\s*document/ },
  { label: 'vi_resetModules_shared_dom', re: /vi\.resetModules\s*\(\s*\)/ },
  { label: 'location_hash_or_history_mutation', re: /\b(?:location\.hash|history\.(?:push|replace)State)\b/ },
  { label: 'shared_listener_leak_comment', re: /still listening|from earlier tests/i },
];

const TIMER_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: 'setTimeout_usage', re: /\bsetTimeout\s*\(/ },
  { label: 'setInterval_usage', re: /\bsetInterval\s*\(/ },
  { label: 'vi_waitFor_polling', re: /\bvi\.waitFor\s*\(/ },
  { label: 'vi_useFakeTimers', re: /\bvi\.useFakeTimers\s*\(/ },
  { label: 'wall_clock_Date_or_performance', re: /\b(?:Date\.now|new Date\(|performance\.now)\b/ },
];

function inferTargetSourceFiles(repoRoot: string, suiteFile: string): string[] {
  const norm = suiteFile.replaceAll('\\', '/');
  const base = norm.replace(/\.(test|spec)\.(ts|tsx|js|jsx)$/, '');
  const candidates = [`${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.jsx`];
  const found: string[] = [];
  for (const rel of candidates) {
    if (fs.existsSync(path.join(repoRoot, rel))) {
      found.push(rel);
    }
  }
  return found;
}

function classifyRootCauseLocation(params: {
  readonly suiteFile: string;
  readonly testSource: string;
  readonly sourceTexts: readonly { readonly file: string; readonly text: string }[];
  readonly detection: FlakyDetectionResult;
  readonly orderDependenceObserved: boolean;
  readonly tzMismatch: boolean;
}): { readonly location: FlakyRootCauseLocation; readonly repairEligible: boolean; readonly summary: string } {
  const { suiteFile, testSource, sourceTexts, detection, orderDependenceObserved, tzMismatch } = params;

  // Passes cleanly in the baseline timezone, fails in a variant -> inspect fixture vs production
  if (detection.classification === 'consistently_passing' && tzMismatch) {
    const testHasLocalDateCtor = /new Date\(\s*\d{4}\s*,\s*\d+/.test(testSource);
    if (testHasLocalDateCtor) {
      return {
        location: 'existing_test_file',
        repairEligible: false,
        summary: `Suite ${suiteFile} passed ${detection.passedRuns}/${detection.runs} under TZ=${detection.tz} but failed under other TZ variant(s) due to local-timezone Date fixture inside the existing test file. Existing tests must remain untouched -> diagnosis-only.`,
      };
    }
    return {
      location: 'source_code',
      repairEligible: true,
      summary: `Suite ${suiteFile} passed under TZ=${detection.tz} but failed under other TZ variant(s); no local-Date fixture detected in test file, indicating source-level timezone sensitivity.`,
    };
  }

  if (detection.classification === 'consistently_passing') {
    if (orderDependenceObserved) {
      return {
        location: 'existing_test_file',
        repairEligible: false,
        summary: `Suite ${suiteFile} passed ${detection.passedRuns}/${detection.runs} default-order runs under TZ=${detection.tz} (95% CI [${detection.wilsonCi95[0]}, ${detection.wilsonCi95[1]}]), but FAILED under shuffled test order due to shared state / leaked listeners between tests in the existing test file. Existing test files must remain untouched -> diagnosis-only for human review.`,
      };
    }
    return {
      location: 'unknown',
      repairEligible: false,
      summary: `Suite ${suiteFile} passed ${detection.passedRuns}/${detection.runs} isolated runs under TZ=${detection.tz} (0 failures; 95% CI [${detection.wilsonCi95[0]}, ${detection.wilsonCi95[1]}]) and passed all checked TZ variants and shuffle seeds. Flakiness did not reproduce.`,
    };
  }

  // Check if the test file itself leaks global state / listeners or uses racy hardcoded sleeps
  const testMutatesGlobals =
    /Object\.definePropert(?:y|ies)\s*\(\s*document/.test(testSource) &&
    /vi\.resetModules\s*\(\s*\)/.test(testSource);
  const testHasLeakedListenerNote = /still listening|from earlier tests/i.test(testSource);
  const testHasShortSleepRace = /new Promise\([^)]*setTimeout\([^,]+,\s*(?:0|10|20|50)\)/.test(testSource);
  const sourceAddsGlobalListeners = sourceTexts.some(
    (s) => /addEventListener\s*\(/.test(s.text) && !/removeEventListener\s*\(/.test(s.text),
  );
  const sourceAddsUncancelledTimer = sourceTexts.some(
    (s) => /setTimeout\s*\(/.test(s.text) && !/clearTimeout\s*\(/.test(s.text),
  );

  if (testHasLeakedListenerNote || (testMutatesGlobals && testHasShortSleepRace && !sourceAddsUncancelledTimer)) {
    return {
      location: 'existing_test_file',
      repairEligible: false,
      summary: `Flakiness in ${suiteFile} (${detection.failedRuns}/${detection.runs} failed under TZ=${detection.tz}${orderDependenceObserved ? '; order-dependent under shuffle' : ''}) originates in the existing test file's shared jsdom state, accumulated listeners across vi.resetModules() re-imports, and short setTimeout races. Per Nightwatch policy, existing test files are never edited -> diagnosis-only for human review.`,
    };
  }

  if (sourceTexts.length > 0 && (sourceAddsGlobalListeners || sourceAddsUncancelledTimer)) {
    // If test file re-imports an IIFE module without teardown (like tracker/index.ts), check whether fixing in source without editing test is safe
    const isIifeTracker = sourceTexts.some((s) => /\(\s*window\s*=>\s*\{/.test(s.text));
    if (isIifeTracker && testMutatesGlobals) {
      return {
        location: 'existing_test_file',
        repairEligible: false,
        summary: `Suite ${suiteFile} (${detection.failedRuns}/${detection.runs} failed under TZ=${detection.tz}) repeatedly re-imports a browser IIFE module via vi.resetModules() into a shared jsdom window/document without isolating listeners/timers between tests. Existing test file must not be modified -> diagnosis-only for human review.`,
      };
    }
    return {
      location: 'source_code',
      repairEligible: true,
      summary: `Flakiness in ${suiteFile} (${detection.failedRuns}/${detection.runs} failed under TZ=${detection.tz}) correlates with uncleaned listeners/timers in production source (${sourceTexts.map((s) => s.file).join(', ')}). Eligible for bounded Tirion source repair without touching existing tests.`,
    };
  }

  return {
    location: 'existing_test_file',
    repairEligible: false,
    summary: `Suite ${suiteFile} (${detection.failedRuns}/${detection.runs} failed under TZ=${detection.tz}; classification=${detection.classification}) has no verified safe source-only fix without editing existing test files -> diagnosis-only for human review.`,
  };
}

export async function diagnoseFlakySuite(params: {
  readonly repoRoot: string;
  readonly detection: FlakyDetectionResult;
  readonly processRegistry: ProcessTreeRegistry;
  readonly runOrderDependenceCheck?: boolean;
  readonly shuffleSeeds?: readonly number[];
  readonly timeoutMs?: number;
  readonly trialRunner?: (opts: SingleSuiteRunOptions) => Promise<Omit<FlakyRerunTrial, 'runIndex'>>;
}): Promise<FlakyDiagnosisResult> {
  const { repoRoot, detection } = params;
  const absTestPath = path.join(repoRoot, detection.suiteFile);
  const testSource = fs.existsSync(absTestPath) ? fs.readFileSync(absTestPath, 'utf8') : '';
  const targetSourceFiles = inferTargetSourceFiles(repoRoot, detection.suiteFile);
  const sourceTexts = targetSourceFiles.map((rel) => ({
    file: rel,
    text: fs.readFileSync(path.join(repoRoot, rel), 'utf8'),
  }));

  const combinedCode = [testSource, ...sourceTexts.map((s) => s.text)].join('\n');
  const sharedStateSignals = scanTextSignals(combinedCode, SHARED_STATE_PATTERNS);
  const timerSignals = scanTextSignals(combinedCode, TIMER_PATTERNS);

  // Order-dependence check using Vitest --sequence.shuffle --sequence.seed
  let orderDependenceChecked = false;
  let orderDependenceObserved = false;
  let orderDependenceDetail = 'Order-dependence shuffle check skipped.';
  if (params.runOrderDependenceCheck !== false) {
    orderDependenceChecked = true;
    const seeds = params.shuffleSeeds ?? [101, 202];
    const runner = params.trialRunner ?? runSingleIsolatedSuiteTrial;
    const seedOutcomes: Array<{ seed: number; passed: boolean; failingTests: readonly string[] }> = [];
    for (const seed of seeds) {
      const res = await runner({
        repoRoot,
        suiteFile: detection.suiteFile,
        tz: detection.tz,
        shuffleSeed: seed,
        processRegistry: params.processRegistry,
        timeoutMs: params.timeoutMs,
      });
      seedOutcomes.push({ seed, passed: res.passed, failingTests: res.failingTests });
    }
    const shuffleFailures = seedOutcomes.filter((s) => !s.passed);
    orderDependenceObserved =
      shuffleFailures.length > 0 &&
      (detection.failedRuns === 0 || shuffleFailures.length !== seedOutcomes.length);
    orderDependenceDetail = `Tested ${seeds.length} shuffle seed(s) [${seeds.join(', ')}]: ${shuffleFailures.length}/${seeds.length} failed (${seedOutcomes.map((s) => `seed=${s.seed}:${s.passed ? 'PASS' : 'FAIL'}`).join(', ')}).`;
  }

  const failedTzVariants = detection.tzVariantResults.filter((v) => !v.passed);
  const tzMismatch = failedTzVariants.length > 0;
  const environmentDependenceDetail =
    detection.tzVariantResults.length === 0
      ? 'No additional TZ variants checked.'
      : failedTzVariants.length === 0
        ? `Passed under all checked TZ variants (${detection.tzVariantResults.map((v) => v.tz).join(', ')}).`
        : `Failed under TZ variant(s): ${failedTzVariants.map((v) => `${v.tz} (${v.failingTests.join('; ') || `exit ${v.exitCode}`})`).join(' | ')}.`;

  const rootCause = classifyRootCauseLocation({
    suiteFile: detection.suiteFile,
    testSource,
    sourceTexts,
    detection,
    orderDependenceObserved,
    tzMismatch,
  });

  let recommendedAction: FlakyDiagnosisResult['recommendedAction'] = 'no_action';
  if (detection.classification === 'flaky' || detection.failedRuns > 0 || tzMismatch || orderDependenceObserved) {
    recommendedAction = rootCause.repairEligible ? 'tirion_repair' : 'diagnosis_only_human_review';
  }

  return {
    suiteFile: detection.suiteFile,
    classification: detection.classification,
    rootCauseLocation: rootCause.location,
    repairEligible: rootCause.repairEligible && recommendedAction === 'tirion_repair',
    targetSourceFiles,
    failingAssertions: detection.failingAssertions,
    sharedStateSignals,
    timerSignals,
    orderDependenceChecked,
    orderDependenceObserved,
    orderDependenceDetail,
    environmentDependenceDetail,
    summary: rootCause.summary,
    recommendedAction,
    diagnosedAt: new Date().toISOString(),
  };
}

export function renderFlakyDiagnosisMarkdown(
  detection: FlakyDetectionResult,
  diagnosis: FlakyDiagnosisResult,
  rerunStats: RerunStatisticsEvidence,
): string {
  const lines: string[] = [
    `# Flaky Test Diagnosis — \`${detection.suiteFile}\``,
    '',
    `- **Evidence Kind:** \`rerun_statistics\` *(never shown as behavioral_replay)*`,
    `- **Base Commit:** \`${detection.baseCommit.slice(0, 12)}\``,
    `- **Classification:** \`${detection.classification}\` (rule: \`${detection.statisticalRule.ruleName}\`)`,
    `- **Base Rerun Results (TZ=${detection.tz}):** ${detection.failedRuns}/${detection.runs} failed (${(detection.flakeRate * 100).toFixed(1)}%, 95% Wilson CI [${(detection.wilsonCi95[0] * 100).toFixed(1)}%, ${(detection.wilsonCi95[1] * 100).toFixed(1)}%])`,
    `- **Timing:** mean ${detection.meanDurationMs}ms (min ${detection.minDurationMs}ms, max ${detection.maxDurationMs}ms)`,
    `- **Root Cause Location:** \`${diagnosis.rootCauseLocation}\``,
    `- **Repair Eligible (without touching existing tests):** ${diagnosis.repairEligible ? 'Yes' : 'No (diagnosis-only for human review; no code PR)'}`,
    `- **Recommended Action:** \`${diagnosis.recommendedAction}\``,
    '',
    '## Diagnosis Summary',
    '',
    diagnosis.summary,
    '',
    '## Signals Captured',
    '',
    `- **Target Source Files:** ${diagnosis.targetSourceFiles.length > 0 ? diagnosis.targetSourceFiles.map((f) => `\`${f}\``).join(', ') : 'none inferred'}`,
    `- **Shared State Signals:** ${diagnosis.sharedStateSignals.length > 0 ? diagnosis.sharedStateSignals.join(', ') : 'none detected'}`,
    `- **Timer Signals:** ${diagnosis.timerSignals.length > 0 ? diagnosis.timerSignals.join(', ') : 'none detected'}`,
    `- **Order Dependence:** ${diagnosis.orderDependenceDetail}`,
    `- **Environment / TZ Dependence:** ${diagnosis.environmentDependenceDetail}`,
    '',
    '## Failing Assertions Observed',
    '',
    ...(diagnosis.failingAssertions.length > 0
      ? diagnosis.failingAssertions.map((a) => `- ${redactSecrets(a)}`)
      : [`- None observed in TZ=${detection.tz} trials.`]),
  ];

  if (!rerunStats.diagnosisOnly && rerunStats.candidateRuns > 0) {
    lines.push(
      '',
      '## Candidate Rerun Verification',
      '',
      `- **Candidate Results (TZ=${detection.tz}):** ${rerunStats.candidateFailures}/${rerunStats.candidateRuns} failed (${((rerunStats.candidateFlakeRate ?? 0) * 100).toFixed(1)}%)`,
      `- **95% Upper Bound on Remaining Flake Rate:** ${rerunStats.zeroFailureUpperBound95 === null ? 'n/a' : `${(rerunStats.zeroFailureUpperBound95 * 100).toFixed(1)}%`}`,
      `- **Binomial p-value Under Base Rate:** ${rerunStats.pValueUnderBaseRate === null ? 'n/a' : String(rerunStats.pValueUnderBaseRate)}`,
    );
  }

  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Candidate Verification (M reruns with 0 failures) & Evidence Freezing
// ---------------------------------------------------------------------------

export async function verifyCandidateFlakyReruns(params: {
  readonly worktreeDir: string;
  readonly detection: FlakyDetectionResult;
  readonly diagnosis: FlakyDiagnosisResult;
  readonly candidateRuns?: number;
  readonly processRegistry: ProcessTreeRegistry;
  readonly timeoutMs?: number;
  readonly trialRunner?: (opts: SingleSuiteRunOptions) => Promise<Omit<FlakyRerunTrial, 'runIndex'>>;
}): Promise<{ readonly passed: boolean; readonly stats: RerunStatisticsEvidence; readonly trials: readonly FlakyRerunTrial[] }> {
  const m = Math.max(1, params.candidateRuns ?? DEFAULT_FLAKY_CANDIDATE_RERUNS);
  const runner = params.trialRunner ?? runSingleIsolatedSuiteTrial;
  const trials: FlakyRerunTrial[] = [];

  for (let i = 1; i <= m; i++) {
    const res = await runner({
      repoRoot: params.worktreeDir,
      suiteFile: params.detection.suiteFile,
      tz: params.detection.tz,
      shuffleSeed: null,
      processRegistry: params.processRegistry,
      timeoutMs: params.timeoutMs,
    });
    trials.push({ runIndex: i, ...res });
  }

  const candidateFailures = trials.filter((t) => !t.passed).length;
  const stats = buildRerunStatisticsEvidence({
    detection: params.detection,
    diagnosis: params.diagnosis,
    candidateRuns: m,
    candidateFailures,
    diagnosisOnly: false,
  });

  return { passed: candidateFailures === 0, stats, trials };
}

export function buildFlakyTestFinding(
  detection: FlakyDetectionResult,
  diagnosis: FlakyDiagnosisResult,
): StaticFinding {
  const normSuite = detection.suiteFile.replaceAll('\\', '/');
  const primaryTarget = diagnosis.targetSourceFiles[0] ?? normSuite;
  const fingerprint = `lane_b_flaky::${normSuite}::${detection.baseCommit.slice(0, 12)}`;
  const findingId = `flaky_${normSuite.replaceAll(/[^a-z0-9]/gi, '_').toLowerCase().slice(0, 44)}`;
  return {
    findingId,
    ruleId: 'nightwatch:flaky-test',
    severity: detection.classification === 'flaky' ? 'high' : 'medium',
    file: primaryTarget,
    symbol: path.posix.basename(normSuite),
    line: 1,
    column: 0,
    title: `Flaky test ${normSuite} (${detection.failedRuns}/${detection.runs} failed under TZ=${detection.tz})`,
    summary: diagnosis.summary,
    evidenceSnippet:
      diagnosis.failingAssertions.slice(0, 3).join('\n') ||
      `${detection.failedRuns}/${detection.runs} failures under TZ=${detection.tz}`,
    rootCause: diagnosis.summary,
    expectedContract: diagnosis.repairEligible
      ? `Eliminate source/setup flake without modifying existing test files; pass M/M isolated TZ=${detection.tz} reruns.`
      : 'Diagnosis-only: existing test file must remain untouched; human review required.',
    fingerprint,
    source: 'local_static',
    targetTestFile: normSuite,
    workLane: 'lane_b_flaky_test',
    flakyDetection: detection,
    flakyDiagnosis: diagnosis,
  };
}

export function freezeFlakyEvidenceBundle(params: {
  readonly runId: string;
  readonly stateDir: string;
  readonly worktreeRootDir: string;
  readonly analysis: AnalysisResult;
  readonly detection: FlakyDetectionResult;
  readonly diagnosis: FlakyDiagnosisResult;
  readonly candidateRuns?: number;
}): FrozenEvidenceBundle {
  const candidateRuns = Math.max(1, params.candidateRuns ?? DEFAULT_FLAKY_CANDIDATE_RERUNS);
  const bundleId = `ev_${crypto
    .createHash('sha256')
    .update(`laneB:${params.runId}:${params.detection.suiteFile}:${params.detection.baseCommit}`)
    .digest('hex')
    .slice(0, 16)}`;
  const evidenceDir = path.resolve(params.stateDir, 'evidence', bundleId);
  assertEvidenceOutsideWorktree(evidenceDir, params.worktreeRootDir);
  fs.mkdirSync(evidenceDir, { recursive: true });

  const findingJsonPath = path.join(evidenceDir, 'finding.json');
  const detectionJsonPath = path.join(evidenceDir, 'detection.json');
  const diagnosisJsonPath = path.join(evidenceDir, 'diagnosis.json');
  const diagnosisMdPath = path.join(evidenceDir, 'diagnosis.md');
  const reproTestPath = path.join(evidenceDir, 'repro.test.mjs');
  const manifestPath = path.join(evidenceDir, 'manifest.json');

  for (const p of [findingJsonPath, detectionJsonPath, diagnosisJsonPath, diagnosisMdPath, reproTestPath, manifestPath]) {
    if (fs.existsSync(p)) {
      fs.chmodSync(p, 0o600);
    }
  }

  const rerunStats = buildRerunStatisticsEvidence({
    detection: params.detection,
    diagnosis: params.diagnosis,
    candidateRuns: params.diagnosis.repairEligible ? candidateRuns : 0,
    candidateFailures: 0,
    diagnosisOnly: !params.diagnosis.repairEligible,
  });

  const runnerScript = `// Frozen Lane B flaky-test rerun verifier (evidenceKind: rerun_statistics)
// Suite: ${params.detection.suiteFile} | Base flake rate: ${params.detection.failedRuns}/${params.detection.runs}
// Stored strictly OUTSIDE the editable repair worktree and verified by SHA-256 manifest.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const worktreeDir = process.env.NIGHTWATCH_TARGET_WORKTREE;
if (!worktreeDir) {
  throw new Error('NIGHTWATCH_TARGET_WORKTREE env var is required.');
}

const vitestCli = path.join(worktreeDir, 'node_modules', 'vitest', 'vitest.mjs');
if (!fs.existsSync(vitestCli)) {
  throw new Error('Vitest CLI not found at ' + vitestCli);
}

const suiteFile = ${JSON.stringify(params.detection.suiteFile)};
const runs = ${candidateRuns};
let failures = 0;
const results = [];

for (let i = 1; i <= runs; i++) {
  try {
    execFileSync(
      process.execPath,
      [vitestCli, 'run', suiteFile, '--no-color'],
      { cwd: worktreeDir, env: { ...process.env, TZ: ${JSON.stringify(params.detection.tz)}, NODE_ENV: 'test' }, stdio: 'pipe', windowsHide: true, timeout: 90_000 },
    );
    results.push({ name: 'rerun #' + i + ' (' + suiteFile + ')', kind: 'defect', passed: true });
  } catch (err) {
    failures += 1;
    results.push({
      name: 'rerun #' + i + ' (' + suiteFile + ')',
      kind: 'defect',
      passed: false,
      error: err instanceof Error ? err.message.slice(0, 260) : String(err).slice(0, 260),
    });
  }
}

console.log(JSON.stringify({
  findingId: ${JSON.stringify(params.analysis.selectedFinding.findingId)},
  ruleId: 'nightwatch:flaky-test',
  evidenceKind: 'rerun_statistics',
  workLane: 'lane_b_flaky_test',
  suiteFile,
  runs,
  failures,
  total: results.length,
  passed: results.length - failures,
  failed: failures,
  results,
}, null, 2));

if (failures > 0) {
  process.exit(1);
}
`;

  fs.writeFileSync(
    findingJsonPath,
    `${JSON.stringify({ bundleId, runId: params.runId, evidenceKind: 'rerun_statistics', workLane: 'lane_b_flaky_test', baseCommit: params.detection.baseCommit, selectedFinding: params.analysis.selectedFinding, rerunStatistics: rerunStats }, null, 2)}\n`,
    'utf8',
  );
  fs.writeFileSync(detectionJsonPath, `${JSON.stringify(params.detection, null, 2)}\n`, 'utf8');
  fs.writeFileSync(diagnosisJsonPath, `${JSON.stringify(params.diagnosis, null, 2)}\n`, 'utf8');
  fs.writeFileSync(
    diagnosisMdPath,
    renderFlakyDiagnosisMarkdown(params.detection, params.diagnosis, rerunStats),
    'utf8',
  );
  fs.writeFileSync(reproTestPath, runnerScript, 'utf8');

  const relFiles = [
    'finding.json',
    'detection.json',
    'diagnosis.json',
    'diagnosis.md',
    'repro.test.mjs',
  ] as const;
  const files = relFiles.map((rel) => {
    const abs = path.join(evidenceDir, rel);
    return {
      relativePath: rel,
      sha256: sha256File(abs),
      bytes: fs.statSync(abs).size,
    };
  });

  const evidenceSha256 = sha256String(JSON.stringify(files));
  const frozenAt = new Date().toISOString();

  fs.writeFileSync(
    manifestPath,
    `${JSON.stringify({ bundleId, runId: params.runId, findingId: params.analysis.selectedFinding.findingId, evidenceKind: 'rerun_statistics', workLane: 'lane_b_flaky_test', baseCommit: params.detection.baseCommit, evidenceSha256, files, frozenAt }, null, 2)}\n`,
    'utf8',
  );

  for (const p of [findingJsonPath, detectionJsonPath, diagnosisJsonPath, diagnosisMdPath, reproTestPath, manifestPath]) {
    try {
      fs.chmodSync(p, 0o400);
    } catch {
      // best-effort read-only on Windows
    }
  }

  return {
    bundleId,
    runId: params.runId,
    findingId: params.analysis.selectedFinding.findingId,
    evidenceKind: 'rerun_statistics',
    workLane: 'lane_b_flaky_test',
    repoRoot: params.analysis.repoRoot,
    baseCommit: params.detection.baseCommit,
    evidenceDir,
    reproTestPath,
    findingJsonPath,
    manifestPath,
    evidenceSha256,
    files,
    frozenAt,
    rerunStatistics: rerunStats,
  };
}
