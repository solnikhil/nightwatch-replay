/**
 * src/lane-a-additive-test.ts
 * Lane A: Additive regression test authoring, independent validation (negative control,
 * base assertion failure, V8 coverage, no source-text reading), and out-of-worktree freezing
 * for Sonar findings skipped as `missing_public_test`.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveExecutable } from './executable-resolver.js';
import {
  deriveAdversarialTemplatesForRegex,
  extractRegexLiteralsAtLines,
  resolveS8786TargetInvocation,
} from './input-minimizer.js';
import {
  assertEvidenceOutsideWorktree,
  assertWorkerEnvFailClosed,
  buildIsolatedWorkerEnv,
  redactSecrets,
  sha256File,
  sha256String,
  validatePrAdditiveTestNoTimingAssertions,
  type TimingAssertionCheckResult,
} from './isolation.js';
export { validatePrAdditiveTestNoTimingAssertions, type TimingAssertionCheckResult };
import type { NightwatchLedgerStore } from './ledger-store.js';
import { classifyProviderLimitError } from './rate-limit.js';
import { parseTirionUsage } from './tirion-runner.js';
import type {
  AdditiveTestAuthoringMethod,
  AdditiveTestExpectedBehaviorSource,
  AdditiveTestProvenance,
  AdditiveTestValidationResult,
  AnalysisResult,
  BaseDefectFailureKind,
  FrozenEvidenceBundle,
  IndependentBehaviorSourceRef,
  PublishTargetMode,
  StaticFinding,
} from './types.js';
import { ProcessTreeRegistry, terminateProcessTree } from './win-process-tree.js';
import {
  checkoutDetachedReplayWorktree,
  ensureLocalMirror,
  removeWorktree,
} from './worktree-manager.js';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// Forbidden source-text reading guard (strictly fail-closed)
// ---------------------------------------------------------------------------

const SOURCE_TEXT_READ_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'import_node_fs', pattern: /from\s+['"](?:node:)?fs(?:\/promises)?['"]/ },
  { label: 'require_node_fs', pattern: /require\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)/ },
  { label: 'readFileSync_call', pattern: /\breadFileSync\s*\(/ },
  { label: 'readFile_call', pattern: /\breadFile\s*\(/ },
  { label: 'createReadStream_call', pattern: /\bcreateReadStream\s*\(/ },
  { label: 'openSync_call', pattern: /\bopenSync\s*\(/ },
  { label: 'bun_file_call', pattern: /\bBun\.file\s*\(/ },
  { label: 'dynamic_fs_import', pattern: /import\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)/ },
];

export interface SourceTextReadCheckResult {
  readonly ok: boolean;
  readonly sourceTextReadDetected: boolean;
  readonly matches: readonly string[];
  readonly importsTarget: boolean;
  readonly reason: string | null;
}

/**
 * Verifies an additive regression test imports and executes real target code
 * and NEVER reads source text from disk.
 */
export function validateAdditiveTestNoSourceRead(
  testSource: string,
  targetFile: string,
): SourceTextReadCheckResult {
  const matches: string[] = [];
  for (const rule of SOURCE_TEXT_READ_PATTERNS) {
    if (rule.pattern.test(testSource)) {
      matches.push(rule.label);
    }
  }

  const normTarget = targetFile.replaceAll('\\', '/');
  const withoutExt = normTarget.replace(/\.(ts|tsx|js|jsx|mts|mjs)$/, '');
  const baseName = path.posix.basename(withoutExt);
  const aliasPath = withoutExt.startsWith('src/') ? `@/${withoutExt.slice(4)}` : withoutExt;

  const importPatterns = [
    new RegExp(`from\\s+['"][^'"]*${escapeRegexLiteral(baseName)}(?:\\.\\w+)?['"]`),
    new RegExp(`from\\s+['"]${escapeRegexLiteral(aliasPath)}(?:\\.\\w+)?['"]`),
    new RegExp(`import\\([^)]*${escapeRegexLiteral(baseName)}`),
  ];
  const importsTarget = importPatterns.some((re) => re.test(testSource));

  const sourceTextReadDetected = matches.length > 0;
  if (sourceTextReadDetected) {
    return {
      ok: false,
      sourceTextReadDetected: true,
      matches,
      importsTarget,
      reason: `Additive test must execute target code, not read source text (matched: ${matches.join(', ')}).`,
    };
  }
  if (!importsTarget) {
    return {
      ok: false,
      sourceTextReadDetected: false,
      matches: [],
      importsTarget: false,
      reason: `Additive test does not import the real target module '${normTarget}' (expected import referencing '${baseName}' or '${aliasPath}').`,
    };
  }
  return {
    ok: true,
    sourceTextReadDetected: false,
    matches: [],
    importsTarget: true,
    reason: null,
  };
}

function escapeRegexLiteral(raw: string): string {
  return raw.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// Provenance policy & independent expected-behavior source checks (fail-closed)
// ---------------------------------------------------------------------------

const NON_HUMAN_AUTHOR_PLACEHOLDERS: ReadonlySet<string> = new Set([
  'unknown',
  'agent',
  'ai',
  'bot',
  'llm',
  'auto',
  'system',
  'anonymous',
]);

export function validateAdditiveTestProvenancePolicy(params: {
  readonly authoringMethod: AdditiveTestAuthoringMethod;
  readonly templateId?: string | null;
  readonly templateVersion?: string | null;
  readonly authorName?: string | null;
  readonly authoringSessionId?: string | null;
  readonly publishMode?: PublishTargetMode;
  readonly githubPublishRepo?: string;
}): void {
  const isGithubPublish =
    params.publishMode === 'github' ||
    (params.publishMode !== 'local' && Boolean(params.githubPublishRepo));

  if (params.authoringMethod === 'developer_agent_authored') {
    if (isGithubPublish) {
      throw new Error(
        'Refusing developer_agent_authored additive test in --publish github shift (fail-closed policy).',
      );
    }
    return;
  }

  if (params.authoringMethod === 'human_authored') {
    const trimmed = (params.authorName ?? '').trim();
    if (!trimmed || NON_HUMAN_AUTHOR_PLACEHOLDERS.has(trimmed.toLowerCase())) {
      throw new Error(
        'human_authored additive test requires an explicit named human author (authorName).',
      );
    }
    return;
  }

  if (params.authoringMethod === 'template_generated') {
    if (!(params.templateId ?? '').trim() || !(params.templateVersion ?? '').trim()) {
      throw new Error(
        'template_generated additive test requires non-empty templateId and templateVersion.',
      );
    }
    return;
  }

  if (params.authoringMethod === 'tirion_authored') {
    if (!(params.authoringSessionId ?? '').trim()) {
      throw new Error(
        'tirion_authored additive test requires a non-empty authoringSessionId.',
      );
    }
  }
}

export const ORDERING_OR_FORMATTING_PREFERENCE_RULES: ReadonlySet<string> = new Set([
  'typescript:S2871',
]);

export function requiresIndependentBehaviorSource(ruleId: string): boolean {
  return ORDERING_OR_FORMATTING_PREFERENCE_RULES.has(ruleId);
}

export interface ExpectedBehaviorSufficiencyResult {
  readonly sufficient: boolean;
  readonly downgradeReason: string | null;
}

const INDEPENDENT_SOURCE_KINDS: ReadonlySet<AdditiveTestExpectedBehaviorSource> = new Set([
  'documented_contract',
  'consumer_contract',
]);

function looksLikeRuleOnlyStatement(statement: string, ruleId: string): boolean {
  const lower = statement.toLowerCase();
  const shortRule = ruleId.replace(/^typescript:/i, '').toLowerCase();
  return (
    (lower.includes('sonar') || lower.includes(shortRule)) &&
    !lower.includes('consumer') &&
    !lower.includes('caller') &&
    !lower.includes('readme') &&
    !lower.includes('spec') &&
    !lower.includes('doc') &&
    !lower.includes('ui')
  );
}

/**
 * Lane A may label `behavioral_replay` only when the expected behavior comes from
 * a recorded independent source that actually states that behavior.
 * For ordering or formatting preference rules (such as typescript:S2871), a Sonar
 * rule message alone is never sufficient; without a recorded independent consumer/doc
 * source, the finding MUST downgrade to `static_recheck` with an explicit reason.
 */
export function evaluateLaneAExpectedBehaviorSufficiency(
  finding: StaticFinding,
  draft: Pick<
    AuthoredAdditiveTestDraft,
    'expectedBehaviorSources' | 'expectedBehaviorRationale' | 'independentBehaviorSource'
  >,
): ExpectedBehaviorSufficiencyResult {
  if (!requiresIndependentBehaviorSource(finding.ruleId)) {
    if (draft.expectedBehaviorSources.length === 0 || !draft.expectedBehaviorRationale.trim()) {
      return {
        sufficient: false,
        downgradeReason: `Downgraded to static_recheck: missing recorded expected-behavior source or rationale for ${finding.ruleId}.`,
      };
    }
    return { sufficient: true, downgradeReason: null };
  }

  const hasIndependentKind = draft.expectedBehaviorSources.some((s) =>
    INDEPENDENT_SOURCE_KINDS.has(s),
  );
  const src = draft.independentBehaviorSource;
  if (
    !hasIndependentKind ||
    !src ||
    !src.reference.trim() ||
    !src.statement.trim() ||
    looksLikeRuleOnlyStatement(src.statement, finding.ruleId)
  ) {
    return {
      sufficient: false,
      downgradeReason: `Downgraded to static_recheck: ${finding.ruleId} flags an ordering/formatting preference; a rule message alone does not establish intended behavior without a recorded independent source (consumer, docs, or UI contract).`,
    };
  }

  return { sufficient: true, downgradeReason: null };
}

// ---------------------------------------------------------------------------
// Vitest JSON parsing & failure classification
// ---------------------------------------------------------------------------

export interface VitestAssertionJson {
  readonly fullName?: string;
  readonly title?: string;
  readonly status?: string;
  readonly failureMessages?: readonly string[];
}

export interface VitestTestFileJson {
  readonly name?: string;
  readonly status?: string;
  readonly message?: string;
  readonly assertionResults?: readonly VitestAssertionJson[];
}

export interface VitestJsonReport {
  readonly numTotalTests?: number;
  readonly numPassedTests?: number;
  readonly numFailedTests?: number;
  readonly success?: boolean;
  readonly testResults?: readonly VitestTestFileJson[];
}

const IMPORT_ERROR_PATTERNS: readonly RegExp[] = [
  /Cannot find module/i,
  /ERR_MODULE_NOT_FOUND/i,
  /Failed to resolve import/i,
  /Failed to load url/i,
  /does not provide an export named/i,
  /is not exported by/i,
  /SyntaxError:/i,
  /Transform failed/i,
  /Cannot find package/i,
];

const TIMEOUT_ERROR_PATTERNS: readonly RegExp[] = [
  /Test timed out/i,
  /Hook timed out/i,
  /timed out in \d+ms/i,
  /command timed out after/i,
];

const ENVIRONMENT_ERROR_PATTERNS: readonly RegExp[] = [
  /DATABASE_URL/i,
  /ECONNREFUSED/i,
  /EACCES/i,
  /EPERM/i,
  /ENOENT/i,
  /window is not defined/i,
  /document is not defined/i,
  /navigator is not defined/i,
  /PrismaClientInitializationError/i,
  /Vitest CLI not available/i,
];

const ASSERTION_ERROR_PATTERNS: readonly RegExp[] = [
  /AssertionError/i,
  /expect\(/i,
  /expected .+ to /i,
  /toBe|toEqual|toStrictEqual|toMatch|toThrow|toBeLessThan|toBeGreaterThan/i,
  /assert\./i,
];

export function classifyBaseFailureKind(params: {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly vitestJson: VitestJsonReport | null;
  readonly combinedOutput: string;
}): { readonly kind: BaseDefectFailureKind; readonly detail: string } {
  if (params.timedOut || TIMEOUT_ERROR_PATTERNS.some((p) => p.test(params.combinedOutput))) {
    return {
      kind: 'timeout',
      detail: `Base defect test timed out (exit=${params.exitCode}): ${params.combinedOutput.slice(-300)}`,
    };
  }

  const fileResults = params.vitestJson?.testResults ?? [];
  const fileMessages = fileResults.map((f) => f.message ?? '').filter(Boolean);
  const failedAssertions = fileResults.flatMap((f) =>
    (f.assertionResults ?? []).filter((a) => a.status === 'failed'),
  );
  const allFailureText = [
    ...fileMessages,
    ...failedAssertions.flatMap((a) => a.failureMessages ?? []),
    params.combinedOutput,
  ].join('\n');

  if (IMPORT_ERROR_PATTERNS.some((p) => p.test(allFailureText))) {
    return {
      kind: 'import_error',
      detail: `Base test failed on module import/syntax error, not an assertion: ${allFailureText.slice(0, 350)}`,
    };
  }

  if (ENVIRONMENT_ERROR_PATTERNS.some((p) => p.test(allFailureText))) {
    return {
      kind: 'environment_error',
      detail: `Base test failed on environment/runtime dependency error, not an assertion: ${allFailureText.slice(0, 350)}`,
    };
  }

  if (params.exitCode === 0 && failedAssertions.length === 0) {
    return {
      kind: 'no_failure',
      detail: 'Base defect test passed unexpectedly on baseCommit (did not reproduce defect).',
    };
  }

  if (failedAssertions.length === 0) {
    return {
      kind: 'other_error',
      detail: `Vitest exited ${params.exitCode} without executing a failing test assertion: ${params.combinedOutput.slice(-350)}`,
    };
  }

  const assertionFailureMessages = failedAssertions.flatMap((a) => a.failureMessages ?? []);
  const looksLikeAssertion = assertionFailureMessages.some((msg) =>
    ASSERTION_ERROR_PATTERNS.some((p) => p.test(msg)),
  );
  if (looksLikeAssertion) {
    const firstMsg = (assertionFailureMessages[0] ?? '').split(/\r?\n/)[0] ?? 'assertion failed';
    return {
      kind: 'assertion',
      detail: `Base reproduced defect via ${failedAssertions.length} assertion failure(s): ${firstMsg.slice(0, 260)}`,
    };
  }

  return {
    kind: 'other_error',
    detail: `Base test failed with non-assertion error: ${(assertionFailureMessages[0] ?? params.combinedOutput).slice(0, 300)}`,
  };
}

// ---------------------------------------------------------------------------
// Proposed additive test path & Vitest runner helpers
// ---------------------------------------------------------------------------

function slugifyToken(raw: string, maxLen = 20): string {
  const dashed = raw.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-');
  let start = 0;
  let end = dashed.length;
  while (start < end && dashed[start] === '-') start += 1;
  while (end > start && dashed[end - 1] === '-') end -= 1;
  return dashed.slice(start, end).slice(0, maxLen) || 'case';
}

export function deriveProposedAdditiveTestPath(finding: StaticFinding): string {
  const norm = finding.file.replaceAll('\\', '/');
  const dir = path.posix.dirname(norm);
  const ext = path.posix.extname(norm);
  const base = path.posix.basename(norm, ext);
  const ruleSlug = slugifyToken(finding.ruleId.replace(/^typescript:/i, ''), 12);
  const symSlug = slugifyToken(finding.symbol === '<module>' ? 'mod' : finding.symbol, 20);
  const testExt = ext === '.tsx' ? '.test.tsx' : '.test.ts';
  return `${dir}/${base}.${ruleSlug}-${symSlug}.additive${testExt}`;
}

function resolveVitestCliPath(worktreeDir: string): string | null {
  const worktreeVitest = path.join(worktreeDir, 'node_modules', 'vitest', 'vitest.mjs');
  if (fs.existsSync(worktreeVitest)) return worktreeVitest;
  const localVitest = path.join(PACKAGE_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
  if (fs.existsSync(localVitest)) return localVitest;
  return null;
}

async function runVitestJsonCommand(params: {
  readonly worktreeDir: string;
  readonly vitestArgs: readonly string[];
  readonly outputJsonPath: string;
  readonly processRegistry: ProcessTreeRegistry;
  readonly timeoutMs: number;
}): Promise<{
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly jsonReport: VitestJsonReport | null;
}> {
  const vitestCli = resolveVitestCliPath(params.worktreeDir);
  if (!vitestCli) {
    return {
      exitCode: 127,
      timedOut: false,
      stdout: '',
      stderr: 'Vitest CLI not available in worktree or harness.',
      jsonReport: null,
    };
  }

  fs.mkdirSync(path.dirname(params.outputJsonPath), { recursive: true });
  const env = buildIsolatedWorkerEnv(process.env, { TZ: 'UTC', NODE_ENV: 'test' });
  assertWorkerEnvFailClosed(env);

  const args = [
    vitestCli,
    'run',
    ...params.vitestArgs,
    '--reporter=json',
    `--outputFile=${params.outputJsonPath}`,
    '--no-color',
  ];

  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: params.worktreeDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    params.processRegistry.register(child);

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let done = false;

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const timer = setTimeout(async () => {
      timedOut = true;
      stderr += `\n[nightwatch] command timed out after ${params.timeoutMs}ms`;
      if (child.pid !== undefined) {
        await terminateProcessTree(child.pid, { reason: 'lane-a-vitest-timeout' });
      }
    }, params.timeoutMs);

    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.pid !== undefined) {
        params.processRegistry.unregister(child.pid);
      }
      let jsonReport: VitestJsonReport | null = null;
      if (fs.existsSync(params.outputJsonPath)) {
        try {
          jsonReport = JSON.parse(fs.readFileSync(params.outputJsonPath, 'utf8')) as VitestJsonReport;
        } catch {
          jsonReport = null;
        }
      }
      resolve({
        exitCode: code ?? -1,
        timedOut,
        stdout: redactSecrets(stdout),
        stderr: redactSecrets(stderr),
        jsonReport,
      });
    };

    child.on('error', (err) => {
      stderr += `\nspawn error: ${err.message}`;
      finish(-1);
    });
    child.on('close', (code) => finish(code));
  });
}

async function measureV8FlaggedLineHits(params: {
  readonly worktreeDir: string;
  readonly testFileRel: string;
  readonly targetFileRel: string;
  readonly flaggedLines: readonly number[];
  readonly reportsDir: string;
  readonly processRegistry: ProcessTreeRegistry;
  readonly timeoutMs: number;
}): Promise<{ readonly confirmed: boolean; readonly hits: number | null; readonly detail: string }> {
  const vitestCli = resolveVitestCliPath(params.worktreeDir);
  if (!vitestCli) {
    return { confirmed: false, hits: null, detail: 'Vitest CLI unavailable for V8 coverage.' };
  }
  fs.mkdirSync(params.reportsDir, { recursive: true });
  const env = buildIsolatedWorkerEnv(process.env, { TZ: 'UTC', NODE_ENV: 'test' });
  assertWorkerEnvFailClosed(env);

  const args = [
    vitestCli,
    'run',
    params.testFileRel,
    '--coverage',
    '--coverage.reportOnFailure',
    `--coverage.include=${params.targetFileRel}`,
    '--coverage.reporter=json',
    `--coverage.reportsDirectory=${params.reportsDir}`,
    '--no-color',
  ];

  const runOut = await new Promise<{ exitCode: number; output: string }>((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: params.worktreeDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    params.processRegistry.register(child);
    let out = '';
    let done = false;
    child.stdout?.on('data', (c: Buffer) => {
      out += c.toString('utf8');
    });
    child.stderr?.on('data', (c: Buffer) => {
      out += c.toString('utf8');
    });
    const timer = setTimeout(async () => {
      if (child.pid !== undefined) {
        await terminateProcessTree(child.pid, { reason: 'lane-a-v8-coverage-timeout' });
      }
    }, params.timeoutMs);
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.pid !== undefined) {
        params.processRegistry.unregister(child.pid);
      }
      resolve({ exitCode: code ?? -1, output: redactSecrets(out) });
    };
    child.on('error', () => finish(-1));
    child.on('close', (code) => finish(code));
  });

  const covJsonPath = path.join(params.reportsDir, 'coverage-final.json');
  if (!fs.existsSync(covJsonPath)) {
    return {
      confirmed: false,
      hits: null,
      detail: `V8 coverage-final.json not generated (exit=${runOut.exitCode}): ${runOut.output.slice(-260)}`,
    };
  }

  const raw = JSON.parse(fs.readFileSync(covJsonPath, 'utf8')) as Record<
    string,
    {
      statementMap: Record<string, { start: { line: number }; end: { line: number } }>;
      s: Record<string, number>;
    }
  >;
  const normTarget = params.targetFileRel.replaceAll('\\', '/');
  const entry = Object.entries(raw).find(([k]) => k.replaceAll('\\', '/').endsWith(normTarget))?.[1];
  if (!entry) {
    return {
      confirmed: false,
      hits: 0,
      detail: `V8 coverage report did not contain ${normTarget}.`,
    };
  }

  const stmtIds = Object.keys(entry.statementMap);
  let maxHits = 0;
  for (const line of params.flaggedLines) {
    for (const id of stmtIds) {
      const loc = entry.statementMap[id];
      if (loc.start.line <= line && loc.end.line >= line) {
        const count = entry.s[id] ?? 0;
        if (count > maxHits) maxHits = count;
      }
    }
  }

  return {
    confirmed: maxHits > 0,
    hits: maxHits,
    detail:
      maxHits > 0
        ? `V8 coverage confirmed flagged line(s) [${params.flaggedLines.join(', ')}] in ${normTarget} executed ${maxHits} time(s).`
        : `V8 coverage recorded 0 hits at flagged line(s) [${params.flaggedLines.join(', ')}] in ${normTarget}.`,
  };
}

// ---------------------------------------------------------------------------
// Full Pre-Freeze Validation (a) Negative Control, (b) Base Assertion Failure, (c) V8 Coverage
// ---------------------------------------------------------------------------

export async function validateAdditiveRegressionTest(params: {
  readonly repoRoot: string;
  readonly baseCommit: string;
  readonly stateDir: string;
  readonly finding: StaticFinding;
  readonly testSource: string;
  readonly proposedPrTestPath?: string;
  readonly processRegistry: ProcessTreeRegistry;
  readonly timeoutMs?: number;
}): Promise<AdditiveTestValidationResult> {
  const validatedAt = new Date().toISOString();
  const timeoutMs = params.timeoutMs ?? 90_000;
  const flaggedLines =
    params.finding.sonarLines && params.finding.sonarLines.length > 0
      ? params.finding.sonarLines
      : [params.finding.line];

  // Gate 0: Strictly reject tests that read source text or don't import target
  const sourceCheck = validateAdditiveTestNoSourceRead(params.testSource, params.finding.file);
  if (!sourceCheck.ok) {
    return {
      passed: false,
      negativeControlPassed: false,
      negativeControlDetail: 'Skipped due to source-text / import policy failure.',
      baseDefectFailed: false,
      baseDefectFailureKind: 'other_error',
      baseDefectDetail: 'Skipped due to source-text / import policy failure.',
      sourceTextReadDetected: sourceCheck.sourceTextReadDetected,
      sourceTextReadMatches: sourceCheck.matches,
      coverageConfirmed: false,
      coverageLineHits: null,
      coverageDetail: 'Skipped due to source-text / import policy failure.',
      rejectionReason: sourceCheck.reason,
      validatedAt,
    };
  }

  const mirrorDir = ensureLocalMirror(params.repoRoot, params.stateDir);
  const tempCheckout = checkoutDetachedReplayWorktree({
    mirrorDir,
    repoRoot: params.repoRoot,
    stateDir: params.stateDir,
    commit: params.baseCommit,
    tag: 'lane-a-val',
  });
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-lane-a-val-'));

  let absTestPathToClean: string | null = null;
  try {
    const relTestPath = (
      params.proposedPrTestPath ?? deriveProposedAdditiveTestPath(params.finding)
    ).replaceAll('\\', '/');
    const absTestPath = path.join(tempCheckout, relTestPath);
    if (fs.existsSync(absTestPath)) {
      return {
        passed: false,
        negativeControlPassed: false,
        negativeControlDetail: 'Refused to overwrite existing file.',
        baseDefectFailed: false,
        baseDefectFailureKind: 'other_error',
        baseDefectDetail: 'Refused to overwrite existing file.',
        sourceTextReadDetected: false,
        sourceTextReadMatches: [],
        coverageConfirmed: false,
        coverageLineHits: null,
        coverageDetail: 'Not run.',
        rejectionReason: `Proposed additive test path '${relTestPath}' already exists in baseCommit.`,
        validatedAt,
      };
    }

    fs.mkdirSync(path.dirname(absTestPath), { recursive: true });
    fs.writeFileSync(absTestPath, params.testSource, 'utf8');
    absTestPathToClean = absTestPath;

    // (a) Negative control: non-defect inputs MUST pass on base
    const negJsonPath = path.join(scratchDir, 'negative-control.json');
    const negRun = await runVitestJsonCommand({
      worktreeDir: tempCheckout,
      vitestArgs: [relTestPath, '-t', 'negative-control'],
      outputJsonPath: negJsonPath,
      processRegistry: params.processRegistry,
      timeoutMs,
    });
    const negPassedCount = negRun.jsonReport?.numPassedTests ?? 0;
    const negFailedCount = negRun.jsonReport?.numFailedTests ?? 0;
    const negativeControlPassed =
      !negRun.timedOut && negRun.exitCode === 0 && negPassedCount >= 1 && negFailedCount === 0;
    const negativeControlDetail = negativeControlPassed
      ? `Negative control passed on base (${negPassedCount} passing non-defect test(s)).`
      : `Negative control failed on base (exit=${negRun.exitCode}, passed=${negPassedCount}, failed=${negFailedCount}): ${(negRun.stderr || negRun.stdout).slice(-300)}`;

    // (b) Base defect reproduction: defect input MUST fail on an assertion (never import/timeout/env)
    const defJsonPath = path.join(scratchDir, 'defect-base.json');
    const defRun = await runVitestJsonCommand({
      worktreeDir: tempCheckout,
      vitestArgs: [relTestPath, '-t', 'defect'],
      outputJsonPath: defJsonPath,
      processRegistry: params.processRegistry,
      timeoutMs,
    });
    const classified = classifyBaseFailureKind({
      exitCode: defRun.exitCode,
      timedOut: defRun.timedOut,
      vitestJson: defRun.jsonReport,
      combinedOutput: `${defRun.stdout}\n${defRun.stderr}`,
    });
    const baseDefectFailed = classified.kind === 'assertion';

    // (c) V8 coverage: authored test MUST execute the flagged line(s)
    const covDir = path.join(scratchDir, 'v8-cov');
    const covRes = await measureV8FlaggedLineHits({
      worktreeDir: tempCheckout,
      testFileRel: relTestPath,
      targetFileRel: params.finding.file,
      flaggedLines,
      reportsDir: covDir,
      processRegistry: params.processRegistry,
      timeoutMs,
    });

    const reasons: string[] = [];
    if (!negativeControlPassed) reasons.push(negativeControlDetail);
    if (!baseDefectFailed) reasons.push(classified.detail);
    if (!covRes.confirmed) reasons.push(covRes.detail);

    return {
      passed: reasons.length === 0,
      negativeControlPassed,
      negativeControlDetail,
      baseDefectFailed,
      baseDefectFailureKind: classified.kind,
      baseDefectDetail: classified.detail,
      sourceTextReadDetected: false,
      sourceTextReadMatches: [],
      coverageConfirmed: covRes.confirmed,
      coverageLineHits: covRes.hits,
      coverageDetail: covRes.detail,
      rejectionReason: reasons.length > 0 ? reasons.join(' | ') : null,
      validatedAt,
    };
  } finally {
    if (absTestPathToClean && fs.existsSync(absTestPathToClean)) {
      try {
        fs.unlinkSync(absTestPathToClean);
      } catch {
        // best-effort unlink before worktree removal
      }
    }
    removeWorktree(mirrorDir, tempCheckout);
    try {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  }
}

// ---------------------------------------------------------------------------
// Rule-Generic Additive Test Templates (derived purely from code AST at runtime)
// ---------------------------------------------------------------------------

export const S8786_TEMPLATE_ID = 's8786_exported_string_fn_timing' as const;
export const S8786_TEMPLATE_VERSION = '1.0.0' as const;

export interface AuthoredAdditiveTestDraft {
  readonly testSource: string;
  readonly authoringMethod: AdditiveTestAuthoringMethod;
  readonly templateId?: string | null;
  readonly templateVersion?: string | null;
  readonly authorName?: string | null;
  readonly authoringSessionId: string | null;
  readonly authoringCostUsd: number;
  readonly expectedBehaviorSources: readonly AdditiveTestExpectedBehaviorSource[];
  readonly expectedBehaviorRationale: string;
  readonly independentBehaviorSource?: IndependentBehaviorSourceRef | null;
  readonly commitToPr?: boolean;
  readonly prTestOmittedReason?: string | null;
  readonly proposedPrTestPath: string;
}

function buildImportSpecifierForTarget(targetFile: string): string {
  const norm = targetFile.replaceAll('\\', '/').replace(/\.(ts|tsx|js|jsx)$/, '');
  return `./${path.posix.basename(norm)}`;
}

/**
 * Generates a rule-generic additive test template purely from the target code at run time
 * (AST regex extraction + exported function signature inspection). Contains ZERO
 * finding-specific branches or per-finding data tables.
 *
 * Returns null if no rule-generic template applies (falling through to isolated Tirion
 * authoring or static_recheck downgrade).
 */
export function generateRuleGenericAdditiveTest(
  repoRoot: string,
  finding: StaticFinding,
): AuthoredAdditiveTestDraft | null {
  const normFile = finding.file.replaceAll('\\', '/');
  const proposedPrTestPath = deriveProposedAdditiveTestPath(finding);
  const importSpec = buildImportSpecifierForTarget(normFile);

  if (finding.ruleId === 'typescript:S8786') {
    const lines = finding.sonarLines?.length ? finding.sonarLines : [finding.line];
    const regexes = extractRegexLiteralsAtLines(repoRoot, normFile, lines);
    const invocation = resolveS8786TargetInvocation(repoRoot, finding);

    if (invocation && regexes.length > 0) {
      const template = deriveAdversarialTemplatesForRegex(regexes[0]!.pattern)[0];
      if (template) {
        const testSource = `import { describe, expect, test } from 'vitest';
import * as targetMod from '${importSpec}';

const invoke = ${invocation.invokeCode};

function trimmedLow(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(1, sorted.length - 1)] ?? 0;
}

describe('${finding.symbol} (${finding.ruleId}) frozen timing check', () => {
  test('[negative-control] executes cleanly on benign input', () => {
    expect(() => invoke(targetMod, 'benign-sample')).not.toThrow();
  });

  test('[defect] avoids super-linear runtime growth on adversarial input', () => {
    const sizes = [1000, 2000, 4000, 8000];
    const makeInput = (n: number) => ${JSON.stringify(template.prefix)} + ${JSON.stringify(template.repeatUnit)}.repeat(n) + ${JSON.stringify(template.suffix)};
    for (let w = 0; w < 3; w++) {
      invoke(targetMod, makeInput(500));
    }
    const samples = sizes.map((n) => {
      const s = makeInput(n);
      const runs: number[] = [];
      for (let r = 0; r < 7; r++) {
        const t0 = performance.now();
        invoke(targetMod, s);
        runs.push(performance.now() - t0);
      }
      return { n, ms: trimmedLow(runs) };
    });
    const ratios: number[] = [];
    for (let i = 1; i < samples.length; i++) {
      ratios.push(samples[i]!.ms / Math.max(samples[i - 1]!.ms, 0.005));
    }
    const tail = ratios.slice(-2);
    const tailMedian = (tail[0]! + tail[1]!) / 2;
    const firstMs = samples[0]!.ms;
    const lastMs = samples[samples.length - 1]!.ms;
    const overallFactor = lastMs / Math.max(firstMs, 0.005);
    const superLinear = lastMs >= 5.0 && tailMedian >= 2.6 && overallFactor >= 20;
    expect(superLinear).toBe(false);
  });
});
`;
        return {
          testSource,
          authoringMethod: 'template_generated',
          templateId: S8786_TEMPLATE_ID,
          templateVersion: S8786_TEMPLATE_VERSION,
          authorName: null,
          authoringSessionId: null,
          authoringCostUsd: 0,
          expectedBehaviorSources: ['type_contract', 'base_non_defect_behavior'],
          expectedBehaviorRationale: `Rule-generic AST template (${S8786_TEMPLATE_ID}@${S8786_TEMPLATE_VERSION}): exported string function ${invocation.targetLabel} must avoid super-linear backtracking on extracted regex ${regexes[0]!.literal}.`,
          commitToPr: false,
          prTestOmittedReason:
            'Timing-based S8786 super-linear growth check is retained as frozen controller evidence only and is never committed into PR diffs to avoid CI flakiness.',
          proposedPrTestPath,
        };
      }
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Isolated Tirion Session Authoring (real overnight shifts; spend counted in shift cap)
// ---------------------------------------------------------------------------

export function buildAdditiveTestAuthoringPrompt(
  finding: StaticFinding,
  proposedPrTestPath: string,
): string {
  const lines = (finding.sonarLines ?? [finding.line]).join(', ');
  return [
    `You are an isolated test-authoring worker. You are NOT fixing the bug; you are writing an independent additive regression test BEFORE any repair exists.`,
    ``,
    `TARGET FINDING:`,
    `- Rule: ${finding.ruleId}`,
    `- File: ${finding.file} (symbol: ${finding.symbol}, lines: ${lines})`,
    `- Title: ${finding.title}`,
    `- Root cause: ${finding.rootCause}`,
    `- Expected contract: ${finding.expectedContract}`,
    ``,
    `OUTPUT FILE: Write ONLY the new Vitest test file at '${proposedPrTestPath}'.`,
    ``,
    `STRICT RULES (FAIL-CLOSED):`,
    `1. Do NOT modify ANY existing file (production or test). Create ONLY '${proposedPrTestPath}'.`,
    `2. The test MUST import and execute the real target code from '${finding.file}'.`,
    `3. NEVER import 'fs'/'node:fs' or call readFileSync/readFile to inspect source code text. Source-text checks are rejected.`,
    `4. NEVER use wall-clock or timing assertions ('performance.now()', 'Date.now()', 'process.hrtime()', 'console.time()') in PR additive tests. PR tests must be purely deterministic.`,
    `5. Include at least one test whose title contains '[negative-control]' that exercises normal non-defect inputs and PASSES on the current base code.`,
    `6. Include at least one test whose title contains '[defect]' that exercises a real behavioral defect contract (from documented/consumer/type behavior, never invented ordering or formatting preferences) and FAILS via a Vitest expect(...) assertion on the current base code while executing lines ${lines}.`,
    `7. Do NOT run tests, git, or shell commands. Use only file read/write tools.`,
  ].join('\n');
}

export async function authorAdditiveTestWithTirion(params: {
  readonly runId: string;
  /** Crew-managed authoring ID; the crew also handles provider-limit retries. */
  readonly authorRunId?: string;
  readonly repoRoot: string;
  readonly baseCommit: string;
  readonly stateDir: string;
  readonly finding: StaticFinding;
  readonly ledger: NightwatchLedgerStore;
  readonly processRegistry: ProcessTreeRegistry;
  readonly perSessionCapUsd: number;
  readonly shiftBudgetCapUsd?: number;
  readonly tirionProviderProfile: string;
  readonly tirionModel: string;
  readonly maxModelRequests?: number;
  readonly timeoutSec?: number;
  readonly abortSignal?: AbortSignal;
  readonly commandOverride?: { readonly file: string; readonly prefixArgs?: readonly string[] };
}): Promise<AuthoredAdditiveTestDraft | null> {
  const proposedPrTestPath = deriveProposedAdditiveTestPath(params.finding);
  const authorRunId = params.authorRunId ?? `${params.runId}_lane_a_author`;
  const reservation = params.ledger.reservePrelaunchSpend({
    runId: authorRunId,
    attemptIndex: 1,
    reserveUsd: params.perSessionCapUsd,
    maxBudgetUsd: params.perSessionCapUsd,
    maxAttempts: 1,
    shiftBudgetCapUsd: params.shiftBudgetCapUsd,
  });

  const mirrorDir = ensureLocalMirror(params.repoRoot, params.stateDir);
  const authorWorktree = checkoutDetachedReplayWorktree({
    mirrorDir,
    repoRoot: params.repoRoot,
    stateDir: params.stateDir,
    commit: params.baseCommit,
    tag: 'lane-a-auth',
  });
  const resultJsonPath = path.join(params.stateDir, 'tirion-results', `${authorRunId}.json`);
  fs.mkdirSync(path.dirname(resultJsonPath), { recursive: true });

  const workerEnv = buildIsolatedWorkerEnv(process.env, {
    TZ: 'UTC',
    TIRION_BUILD_PROVIDER_PROFILE: params.tirionProviderProfile,
    TIRION_SESSION_COST_CAP_USD: reservation.reservedUsd.toFixed(4),
  });
  assertWorkerEnvFailClosed(workerEnv);

  const timeoutSec = params.timeoutSec ?? 120;
  const prompt = buildAdditiveTestAuthoringPrompt(params.finding, proposedPrTestPath);
  const args = [
    '-C',
    authorWorktree,
    '--build-base-model',
    params.tirionModel,
    '--mode',
    'build',
    '--access',
    'workspace',
    '--shell-sandbox',
    'required',
    '--allow-tool',
    'read_*',
    '--allow-tool',
    'write_file',
    '--allow-tool',
    'list_*',
    '--allow-tool',
    'glob*',
    '--allow-tool',
    'grep*',
    '--deny-tool',
    'shell*',
    '--deny-tool',
    '*bash*',
    '--deny-tool',
    'web_*',
    '--deny-tool',
    'browser_*',
    '--deny-tool',
    'computer_*',
    '--deny-tool',
    'mcp_*',
    '--no-subagents',
    '--no-memory-auto-save',
    '--in-process',
    '--ephemeral',
    '--max-model-requests',
    String(params.maxModelRequests ?? 10),
    '--timeout',
    String(timeoutSec),
    '--prompt-permission-mode',
    'fail-on-ask',
    '--format',
    'result-json',
    '--result-file',
    resultJsonPath,
    '--prompt',
    prompt,
  ];

  const spawnFile = params.commandOverride?.file ?? resolveExecutable('tirion');
  const spawnArgs = [...(params.commandOverride?.prefixArgs ?? []), ...args];

  try {
    await new Promise<void>((resolve) => {
      const child = spawn(spawnFile, spawnArgs, {
        cwd: authorWorktree,
        env: workerEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      params.processRegistry.register(child);
      const timer = setTimeout(async () => {
        if (child.pid !== undefined) {
          await terminateProcessTree(child.pid, { reason: 'lane-a-author-timeout' });
        }
      }, (timeoutSec + 20) * 1000);
      const onAbort = () => {
        if (child.pid !== undefined) {
          void terminateProcessTree(child.pid, { reason: 'lane-a-author-abort' });
        }
      };
      params.abortSignal?.addEventListener('abort', onAbort, { once: true });
      child.once('close', () => {
        clearTimeout(timer);
        params.abortSignal?.removeEventListener('abort', onAbort);
        if (child.pid !== undefined) {
          params.processRegistry.unregister(child.pid);
        }
        resolve();
      });
      child.once('error', () => {
        clearTimeout(timer);
        if (child.pid !== undefined) {
          params.processRegistry.unregister(child.pid);
        }
        resolve();
      });
    });

    const parsed = fs.existsSync(resultJsonPath)
      ? (JSON.parse(fs.readFileSync(resultJsonPath, 'utf8')) as Record<string, unknown>)
      : null;
    const usage = parseTirionUsage(parsed as never);
    const settledUsd = usage?.estimatedUsd ?? reservation.reservedUsd;
    const createdPath = path.join(authorWorktree, proposedPrTestPath);

    const sessionId = typeof parsed?.session_id === 'string' && parsed.session_id.trim()
      ? parsed.session_id.trim()
      : null;

    const workerError = typeof parsed?.error === 'string' ? parsed.error : '';
    const limited = params.authorRunId !== undefined && classifyProviderLimitError(workerError).isProviderLimit;
    if (limited || !fs.existsSync(createdPath) || !sessionId) {
      params.ledger.settleSpendReservation(reservation.reservationId, settledUsd, 'failed');
      if (limited) throw new Error(redactSecrets(workerError));
      return null;
    }

    const testSource = fs.readFileSync(createdPath, 'utf8');
    const timingCheck = validatePrAdditiveTestNoTimingAssertions(testSource);
    params.ledger.settleSpendReservation(reservation.reservationId, settledUsd, 'settled');
    return {
      testSource,
      authoringMethod: 'tirion_authored',
      templateId: null,
      templateVersion: null,
      authorName: null,
      authoringSessionId: sessionId,
      authoringCostUsd: settledUsd,
      expectedBehaviorSources: ['type_contract', 'base_non_defect_behavior'],
      expectedBehaviorRationale: `Authored in isolated Tirion session ${sessionId} without visibility into any repair, based on ${params.finding.file}#${params.finding.symbol} type/non-defect contract.`,
      commitToPr: timingCheck.ok,
      prTestOmittedReason: timingCheck.ok ? null : timingCheck.reason,
      proposedPrTestPath,
    };
  } finally {
    const createdCleanup = path.join(authorWorktree, proposedPrTestPath);
    if (fs.existsSync(createdCleanup)) {
      try {
        fs.unlinkSync(createdCleanup);
      } catch {
        // best-effort cleanup before worktree removal
      }
    }
    removeWorktree(mirrorDir, authorWorktree);
  }
}

// ---------------------------------------------------------------------------
// Freeze Validated Additive Evidence Outside Repair Worktree
// ---------------------------------------------------------------------------

function buildFrozenAdditiveRunnerScript(params: {
  readonly finding: StaticFinding;
  readonly source: string;
  readonly frozenTestPath: string;
  readonly frozenTestSha256: string;
  readonly proposedPrTestPath: string;
}): string {
  const relDir = path.posix.dirname(params.proposedPrTestPath.replaceAll('\\', '/'));
  const ext = path.posix.extname(params.proposedPrTestPath);
  return `// Frozen Lane A additive regression test runner generated by Nightwatch Replay
// Finding: ${params.finding.findingId} (${params.finding.file}#${params.finding.symbol})
// Stored strictly OUTSIDE the editable repair worktree and verified by SHA-256 manifest.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const worktreeDir = process.env.NIGHTWATCH_TARGET_WORKTREE;
if (!worktreeDir) {
  throw new Error('NIGHTWATCH_TARGET_WORKTREE env var is required.');
}

const frozenTestPath = ${JSON.stringify(params.frozenTestPath)};
const expectedSha256 = ${JSON.stringify(params.frozenTestSha256)};
const testContent = fs.readFileSync(frozenTestPath, 'utf8');
const actualSha256 = crypto.createHash('sha256').update(testContent).digest('hex');
if (actualSha256 !== expectedSha256) {
  throw new Error('Frozen additive test SHA-256 mismatch: expected ' + expectedSha256 + ', got ' + actualSha256);
}

const vitestCli = path.join(worktreeDir, 'node_modules', 'vitest', 'vitest.mjs');
if (!fs.existsSync(vitestCli)) {
  throw new Error('Vitest CLI not found at ' + vitestCli);
}

const tempRel = ${JSON.stringify(relDir)} + '/__nw_frozen_' + crypto.randomBytes(6).toString('hex') + '.test' + ${JSON.stringify(ext === '.tsx' ? '.tsx' : '.ts')};
const tempAbs = path.join(worktreeDir, tempRel);
const reportPath = path.join(os.tmpdir(), 'nw-lane-a-run-' + crypto.randomBytes(6).toString('hex') + '.json');

fs.mkdirSync(path.dirname(tempAbs), { recursive: true });
fs.writeFileSync(tempAbs, testContent, 'utf8');

let exitCode = 0;
try {
  try {
    execFileSync(
      process.execPath,
      [vitestCli, 'run', tempRel, '--reporter=json', '--outputFile=' + reportPath, '--no-color'],
      { cwd: worktreeDir, env: { ...process.env, TZ: 'UTC', NODE_ENV: 'test' }, stdio: 'pipe', windowsHide: true, timeout: 90_000 },
    );
  } catch {
    // Expected non-zero exit when defect assertions fail on baseCommit
  }

  if (!fs.existsSync(reportPath)) {
    throw new Error('Vitest did not produce JSON report at ' + reportPath);
  }
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  const assertions = (report.testResults || []).flatMap((f) => f.assertionResults || []);
  const results = assertions.map((a) => {
    const fullName = a.fullName || a.title || 'unnamed';
    const isNeg = /negative-control/i.test(fullName);
    const kind = isNeg ? 'regression' : 'defect';
    const passed = a.status === 'passed';
    return {
      name: fullName,
      kind,
      passed,
      ...(passed ? {} : { error: (a.failureMessages && a.failureMessages[0]) || 'Assertion failed' }),
    };
  });

  const failed = results.filter((r) => !r.passed);
  console.log(JSON.stringify({
    findingId: ${JSON.stringify(params.finding.findingId)},
    ruleId: ${JSON.stringify(params.finding.ruleId)},
    evidenceKind: 'behavioral_replay',
    workLane: 'lane_a_additive_test',
    source: ${JSON.stringify(params.source)},
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    results,
  }, null, 2));

  if (failed.length > 0) {
    exitCode = 1;
  }
} finally {
  try { fs.unlinkSync(tempAbs); } catch {}
  try { fs.unlinkSync(reportPath); } catch {}
}
if (exitCode !== 0) {
  process.exit(exitCode);
}
`;
}

/**
 * Freezes a validated Lane A additive regression test and its provenance strictly outside
 * Tirion's editable worktree (`0o400` permissions, SHA-256 manifest).
 * Refuses to freeze if validation did not pass.
 */
export function freezeAdditiveEvidenceBundle(params: {
  readonly runId: string;
  readonly stateDir: string;
  readonly worktreeRootDir: string;
  readonly analysis: AnalysisResult;
  readonly draft: AuthoredAdditiveTestDraft;
  readonly validation: AdditiveTestValidationResult;
  readonly publishMode?: PublishTargetMode;
  readonly githubPublishRepo?: string;
}): FrozenEvidenceBundle {
  if (!params.validation.passed) {
    throw new Error(
      `Refusing to freeze unvalidated Lane A additive test: ${params.validation.rejectionReason ?? 'validation failed'}`,
    );
  }

  validateAdditiveTestProvenancePolicy({
    authoringMethod: params.draft.authoringMethod,
    templateId: params.draft.templateId,
    templateVersion: params.draft.templateVersion,
    authorName: params.draft.authorName,
    authoringSessionId: params.draft.authoringSessionId,
    publishMode: params.publishMode,
    githubPublishRepo: params.githubPublishRepo,
  });

  const sufficiency = evaluateLaneAExpectedBehaviorSufficiency(
    params.analysis.selectedFinding,
    params.draft,
  );
  if (!sufficiency.sufficient) {
    throw new Error(
      `Refusing to freeze Lane A additive test as behavioral_replay: ${sufficiency.downgradeReason ?? 'insufficient expected behavior source'}`,
    );
  }

  const timingCheck = validatePrAdditiveTestNoTimingAssertions(params.draft.testSource);
  const commitToPr = params.draft.commitToPr !== false && timingCheck.ok;
  const prTestOmittedReason = commitToPr
    ? null
    : (params.draft.prTestOmittedReason ??
      timingCheck.reason ??
      'Retained as frozen controller evidence only; no deterministic additive test committed to PR.');

  const bundleId = `ev_${crypto
    .createHash('sha256')
    .update(`laneA:${params.runId}:${params.analysis.selectedFinding.fingerprint}:${params.analysis.baseCommit}`)
    .digest('hex')
    .slice(0, 16)}`;
  const evidenceDir = path.resolve(params.stateDir, 'evidence', bundleId);
  assertEvidenceOutsideWorktree(evidenceDir, params.worktreeRootDir);
  fs.mkdirSync(evidenceDir, { recursive: true });

  const findingJsonPath = path.join(evidenceDir, 'finding.json');
  const frozenTestPath = path.join(evidenceDir, 'additive.test.ts');
  const provenanceJsonPath = path.join(evidenceDir, 'provenance.json');
  const reproTestPath = path.join(evidenceDir, 'repro.test.mjs');
  const manifestPath = path.join(evidenceDir, 'manifest.json');

  for (const p of [findingJsonPath, frozenTestPath, provenanceJsonPath, reproTestPath, manifestPath]) {
    if (fs.existsSync(p)) {
      fs.chmodSync(p, 0o600);
    }
  }

  fs.writeFileSync(frozenTestPath, params.draft.testSource, 'utf8');
  const frozenTestSha256 = sha256File(frozenTestPath);
  const flaggedLines =
    params.analysis.selectedFinding.sonarLines && params.analysis.selectedFinding.sonarLines.length > 0
      ? params.analysis.selectedFinding.sonarLines
      : [params.analysis.selectedFinding.line];

  const provenance: AdditiveTestProvenance = {
    lane: 'lane_a_additive_test',
    authoringMethod: params.draft.authoringMethod,
    templateId: params.draft.templateId ?? null,
    templateVersion: params.draft.templateVersion ?? null,
    authorName: params.draft.authorName ?? null,
    authoringSessionId: params.draft.authoringSessionId,
    authoringCostUsd: params.draft.authoringCostUsd,
    expectedBehaviorSources: params.draft.expectedBehaviorSources,
    expectedBehaviorRationale: params.draft.expectedBehaviorRationale,
    independentBehaviorSource: params.draft.independentBehaviorSource ?? null,
    expectedBehaviorSufficient: true,
    commitToPr,
    prTestOmittedReason,
    targetFile: params.analysis.selectedFinding.file,
    targetSymbol: params.analysis.selectedFinding.symbol,
    flaggedLines,
    proposedPrTestPath: params.draft.proposedPrTestPath,
    frozenTestPath,
    frozenTestSha256,
    testLineCount: params.draft.testSource.split(/\r?\n/).length,
    validation: params.validation,
    authoredAt: new Date().toISOString(),
  };

  const runnerScript = buildFrozenAdditiveRunnerScript({
    finding: params.analysis.selectedFinding,
    source: params.analysis.source ?? 'sonarcloud',
    frozenTestPath,
    frozenTestSha256,
    proposedPrTestPath: params.draft.proposedPrTestPath,
  });

  const findingPayload = {
    bundleId,
    runId: params.runId,
    evidenceKind: 'behavioral_replay' as const,
    workLane: 'lane_a_additive_test' as const,
    baseCommit: params.analysis.baseCommit,
    selectedFinding: params.analysis.selectedFinding,
    additiveTestProvenance: provenance,
  };

  fs.writeFileSync(findingJsonPath, `${JSON.stringify(findingPayload, null, 2)}\n`, 'utf8');
  fs.writeFileSync(provenanceJsonPath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
  fs.writeFileSync(reproTestPath, runnerScript, 'utf8');

  const files = [
    {
      relativePath: 'finding.json',
      sha256: sha256File(findingJsonPath),
      bytes: fs.statSync(findingJsonPath).size,
    },
    {
      relativePath: 'additive.test.ts',
      sha256: frozenTestSha256,
      bytes: fs.statSync(frozenTestPath).size,
    },
    {
      relativePath: 'provenance.json',
      sha256: sha256File(provenanceJsonPath),
      bytes: fs.statSync(provenanceJsonPath).size,
    },
    {
      relativePath: 'repro.test.mjs',
      sha256: sha256File(reproTestPath),
      bytes: fs.statSync(reproTestPath).size,
    },
  ];

  const evidenceSha256 = sha256String(JSON.stringify(files));
  const frozenAt = new Date().toISOString();

  const manifest = {
    bundleId,
    runId: params.runId,
    findingId: params.analysis.selectedFinding.findingId,
    evidenceKind: 'behavioral_replay' as const,
    workLane: 'lane_a_additive_test' as const,
    baseCommit: params.analysis.baseCommit,
    evidenceSha256,
    files,
    frozenAt,
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  for (const p of [findingJsonPath, frozenTestPath, provenanceJsonPath, reproTestPath, manifestPath]) {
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
    evidenceKind: 'behavioral_replay',
    workLane: 'lane_a_additive_test',
    repoRoot: params.analysis.repoRoot,
    baseCommit: params.analysis.baseCommit,
    evidenceDir,
    reproTestPath,
    findingJsonPath,
    manifestPath,
    evidenceSha256,
    files,
    frozenAt,
    additiveTestProvenance: provenance,
  };
}
