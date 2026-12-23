import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveExecutable } from './executable-resolver.js';
import {
  assertEvidenceOutsideWorktree,
  buildIsolatedWorkerEnv,
  redactSecrets,
  sha256File,
  snapshotProtectedTests,
  validatePrAdditiveTestNoTimingAssertions,
  verifyProtectedTestsIntegrity,
} from './isolation.js';
import type { NightwatchLedgerStore } from './ledger-store.js';
import type {
  AnalysisResult,
  FrozenEvidenceBundle,
  ProtectedTestAudit,
  RepairAttemptRecord,
  RepairOutcome,
  StaticFinding,
  TirionUsageMetrics,
} from './types.js';
import {
  ProcessTreeRegistry,
  terminateProcessTree,
} from './win-process-tree.js';
import {
  commitLocalRepair,
  validateRepairScope,
  getWorktreeChangedFiles,
  linkNodeModulesReadOnly,
  resetWorktreeHard,
  unlinkNodeModulesJunction,
} from './worktree-manager.js';

export interface TirionRepairOptions {
  readonly runId: string;
  readonly worktreeDir: string;
  readonly branchName: string;
  readonly baseCommit: string;
  readonly stateDir: string;
  readonly analysis: AnalysisResult;
  readonly evidence: FrozenEvidenceBundle;
  readonly ledger: NightwatchLedgerStore;
  readonly processRegistry: ProcessTreeRegistry;
  readonly maxBudgetUsd: number;
  readonly perAttemptReserveUsd: number;
  readonly shiftBudgetCapUsd?: number;
  readonly maxAttempts: number;
  readonly maxModelRequests: number;
  readonly attemptTimeoutSec: number;
  readonly tirionProviderProfile: string;
  readonly tirionModel: string;
  readonly repairDriver: 'tirion' | 'deterministic_test_patch';
  readonly abortSignal?: AbortSignal;
  /** Optional quick check callback run after each attempt to drive bounded retries. */
  readonly quickVerify?: (worktreeDir: string) => Promise<{ passed: boolean; output: string }>;
}

interface ParsedTirionResultJson {
  readonly session_id?: string;
  readonly incomplete?: unknown;
  readonly outcome?: { readonly status?: string };
  readonly exit_code?: number;
  readonly exit_classification?: string;
  readonly error?: string;
  readonly provider?: string;
  readonly effective_model?: string;
  readonly configured_model?: string;
  readonly model_steps?: number;
  readonly sandbox_degraded?: boolean;
  readonly approval_bypass?: boolean;
  readonly tools?: { readonly calls?: number; readonly successes?: number; readonly errors?: number };
  readonly usage?: {
    readonly session?: {
      readonly input_tokens?: number;
      readonly output_tokens?: number;
      readonly estimated_usd_micros?: number;
    };
    readonly turn?: {
      readonly input_tokens?: number;
      readonly output_tokens?: number;
      readonly estimated_usd_micros?: number;
    };
  };
}

export function parseTirionUsage(parsed: ParsedTirionResultJson | null): TirionUsageMetrics | null {
  if (!parsed) return null;
  const bucket = parsed.usage?.session ?? parsed.usage?.turn;
  const micros = bucket?.estimated_usd_micros;
  if (micros === undefined || !Number.isSafeInteger(micros) || micros < 0) return null;
  return {
    inputTokens: bucket?.input_tokens ?? 0,
    outputTokens: bucket?.output_tokens ?? 0,
    estimatedUsdMicros: micros,
    estimatedUsd: Number((micros / 1_000_000).toFixed(6)),
    modelSteps: parsed.model_steps ?? 0,
    toolCalls: parsed.tools?.calls ?? 0,
    provider: parsed.provider ?? 'unknown',
    model: parsed.effective_model ?? parsed.configured_model ?? 'unknown',
    sandboxDegraded: Boolean(parsed.sandbox_degraded),
    approvalBypass: Boolean(parsed.approval_bypass),
  };
}

export function buildRepairPrompt(
  analysis: AnalysisResult,
  attemptIndex: number,
  previousFeedback: string | null,
): string {
  const f = analysis.selectedFinding;
  const retrySection = previousFeedback
    ? `\n\nPREVIOUS ATTEMPT ${attemptIndex - 1} FAILED VERIFICATION:\n${previousFeedback.slice(0, 1200)}\nFix the remaining issue cleanly.`
    : '';

  if (f.ruleId === 'typescript:S7767') {
    const sonarKeys = [...(f.relatedSonarIssueKeys ?? []), ...(f.sonarIssueKey ? [f.sonarIssueKey] : [])].join(', ') || 'n/a';
    const lines = (f.sonarLines ?? []).join(', ') || 'see file';
    return [
      `You are an isolated automated repair worker inside a clean local git worktree.`,
      `Fix the following SonarCloud defect in ${f.file} (symbol: ${f.symbol}):`,
      ``,
      `FINDING ${f.findingId}: ${f.title}`,
      `SONAR RULE: ${f.ruleId}  SONAR KEYS: ${sonarKeys}  LINES: ${lines}`,
      `ROOT CAUSE: ${f.rootCause}`,
      `EXPECTED CONTRACT: ${f.expectedContract}`,
      ``,
      `STRICT RULES (FAIL-CLOSED):`,
      `1. Edit ONLY ${f.file}. Replace ALL occurrences of ~~ (double-bitwise-NOT truncation) in ${f.symbol} with Math.trunc(...), so durations >= 2^31 seconds do not suffer 32-bit signed integer overflow while preserving exact behavior for smaller values.`,
      `2. DO NOT modify or delete ANY pre-existing test file. Pre-existing tests are protected and hashed.`,
      `3. DO NOT add new tests. The controller already owns the reproducer (frozen fixture).`,
      `4. Do NOT run git commit, git push, or any network command.`,
      `5. Do NOT run tests, pnpm, git, shell commands, or any verification. A separate trusted controller runs tests AFTER your session. Use only file read and edit tools.`,
      `6. Prefer <15 changed lines. After editing return a short summary of the edit.`,
      retrySection,
    ].join('\n');
  }

  if (f.findingId === 'UMAMI-DATE-001' || f.ruleId === 'ts-strict-null-arithmetic/optional-num-nan') {
    return [
      `You are an isolated automated repair worker inside a clean local git worktree.`,
      `Fix the following verified static defect in ${f.file} (symbol: ${f.symbol}, line ${f.line}):`,
      ``,
      `FINDING ${f.findingId}: ${f.title}`,
      `ROOT CAUSE: ${f.rootCause}`,
      `EXPECTED CONTRACT: ${f.expectedContract}`,
      ``,
      `STRICT RULES (FAIL-CLOSED):`,
      `1. Edit ONLY ${f.file} to fix the production bug cleanly and minimally.`,
      `2. DO NOT modify or delete ANY pre-existing test file (such as src/lib/date.test.ts). Pre-existing tests are protected and hashed; any modification will reject the patch.`,
      `3. For this focused repair edit date.ts only. Do not add tests. The controller already owns the reproducer. Prefer a minimal guard under 20 changed lines.`,
      `4. Do NOT run git commit, git push, or any network command.`,
      `5. Specifically in getOffsetDateRange(dateRange, offset) in src/lib/date.ts:`,
      `   - Keep offset === 0 returning dateRange unchanged.`,
      `   - Keep all existing preset branches (day, week, month, year) intact.`,
      `   - When dateRange is an explicit range (originalUnit is undefined or num is undefined/not finite), shift startDate and endDate by the span duration (+endDate - +startDate) * offset (or if span is 0, at least 1 unit via DATE_FUNCTIONS[unit].add with num ?? 1), so both startDate and endDate are valid non-NaN Date instances that preserve span duration and move forward for offset > 0 and backward for offset < 0.`,
      `   - Also ensure DATE_FUNCTIONS[unit] lookup cannot crash if unit is missing.`,
      `6. Do NOT run tests, pnpm, git, shell commands, or any verification. A separate trusted controller runs tests AFTER your session. Use only file read and edit tools. After editing immediately return a short final response summarizing the edit and state tests deferred to controller.`,
      retrySection,
    ].join('\n');
  }

  if (f.workLane === 'lane_b_flaky_test' && f.flakyDiagnosis) {
    const allowedList = f.flakyDiagnosis.targetSourceFiles.join(', ') || f.file;
    return [
      `You are an isolated automated repair worker inside a clean local git worktree.`,
      `Fix the root cause of flakiness for test suite ${f.targetTestFile ?? f.symbol}:`,
      ``,
      `FINDING ${f.findingId}: ${f.title}`,
      `ROOT CAUSE LOCATION: ${f.flakyDiagnosis.rootCauseLocation}`,
      `DIAGNOSIS: ${f.flakyDiagnosis.summary}`,
      `OBSERVED FAILING ASSERTIONS: ${f.flakyDiagnosis.failingAssertions.slice(0, 3).join(' | ') || 'see diagnosis'}`,
      `ALLOWED SOURCE/SETUP TARGET FILES: ${allowedList}`,
      ``,
      `STRICT RULES (FAIL-CLOSED):`,
      `1. Edit ONLY the allowed source/setup file(s) (${allowedList}) to eliminate the flaky behavior cleanly and minimally (<150 lines).`,
      `2. DO NOT modify or delete ANY pre-existing test file (*.test.*, *.spec.*). Pre-existing tests are protected and hashed.`,
      `3. Do NOT run git commit, git push, tests, shell commands, or any verification. A separate trusted controller runs M isolated reruns AFTER your session.`,
      retrySection,
    ].join('\n');
  }

  if (f.bugTarget) {
    const promiseGuidance = f.ruleId === 'typescript:S9383' ? [
      'Read similar calls in this codebase and use the same rejection-handling convention. Preserve caller-visible behavior unless the bug requires changing it.',
      'Await or return the original promise, or give it a substantive terminal rejection handler. Do not use void, an empty handler, or delete the call.',
      'In your final response, state in one sentence what happens if the promise rejects. If you added an await in a request handler, React component, or hook, also explain what timing a human should review.',
    ] : [];
    return [
      'You are an isolated automated repair worker inside a clean local git worktree.',
      `Fix ${f.ruleId} (${f.title}) in ${f.file}, enclosing scope ${f.symbol}.`,
      `FLAGGED EXPRESSION:\n${f.bugTarget.text}`,
      `SURROUNDING CODE:\n${f.evidenceSnippet}`,
      `ROOT CAUSE: ${f.rootCause}`,
      `EXPECTED CONTRACT: ${f.expectedContract}`,
      ...promiseGuidance,
      `Edit only ${f.file}. Do not disable rules or use suppression comments. Do not modify, delete, or add tests.`,
      'Use only file-read and edit tools. Do not run shell commands, tests, verification, git commit, git push, or network commands.',
      retrySection,
    ].join('\n');
  }

  // Generic safe Sonar rules (S8786, S2871, S7773, etc.)
  const sonarKeys =
    [...(f.relatedSonarIssueKeys ?? []), ...(f.sonarIssueKey ? [f.sonarIssueKey] : [])].join(', ') ||
    'n/a';
  const lines = (f.sonarLines ?? [f.line]).join(', ');
  let ruleGuidance = `Edit ONLY ${f.file} around ${f.symbol} (lines ${lines}) to resolve ${f.ruleId} (${f.title}). Minimal edit <25 changed lines.`;
  if (f.ruleId === 'typescript:S8786') {
    ruleGuidance = `Edit ONLY ${f.file} in ${f.symbol} (lines ${lines}). Replace the super-linear regex literal with a simple linear-time string/index implementation (for example, a while loop trimming characters from the start/end with slice, or an equivalent non-backtracking scan) that preserves exact behavior for all inputs including empty strings. Do NOT replace it with another backtracking regex.`;
  } else if (f.ruleId === 'typescript:S7773') {
    ruleGuidance = `Edit ONLY ${f.file} in ${f.symbol} (lines ${lines}). Replace ALL bare parseInt(...) / parseFloat(...) calls in ${f.symbol} with Number.parseInt(...) / Number.parseFloat(...), preserving exact behavior.`;
  } else if (f.ruleId === 'typescript:S2871') {
    ruleGuidance = `Edit ONLY ${f.file} in ${f.symbol} (lines ${lines}). Replace bare .sort() calls with an explicit comparator .sort((a, b) => a.localeCompare(b)) for alphabetical sorting.`;
  }

  return [
    `You are an isolated automated repair worker inside a clean local git worktree.`,
    `Fix the following SonarCloud defect in ${f.file} (symbol: ${f.symbol}, lines: ${lines}):`,
    ``,
    `FINDING ${f.findingId}: ${f.title}`,
    `SONAR RULE: ${f.ruleId}  SONAR KEYS: ${sonarKeys}  LINES: ${lines}`,
    `ROOT CAUSE: ${f.rootCause}`,
    `EXPECTED CONTRACT: ${f.expectedContract}`,
    ``,
    `STRICT RULES (FAIL-CLOSED):`,
    `1. ${ruleGuidance}`,
    `2. DO NOT modify or delete ANY pre-existing test file. Pre-existing tests are protected and hashed.`,
    `3. DO NOT add new tests.`,
    `4. Do NOT run git commit, git push, or any network command.`,
    `5. Do NOT run tests, pnpm, git, shell commands, or any verification. A separate trusted controller runs tests AFTER your session. Use only file read and edit tools.`,
    retrySection,
  ].join('\n');
}

/**
 * Deterministic local repair patcher used ONLY in automated offline/kill-resume unit tests
 * (never in the live Tirion slice, where repairDriver === 'tirion').
 */
function applyDeterministicTestPatch(worktreeDir: string, finding: StaticFinding): void {
  if (finding.ruleId === 'typescript:S7767') {
    const targetFile = path.join(worktreeDir, finding.file);
    let source = fs.readFileSync(targetFile, 'utf8');
    // Replace specific patterns first
    source = source.replace(/~~\(val \/ 86400\)/g, 'Math.trunc(val / 86400)');
    source = source.replace(/~~\(val \/ 3600\)/g, 'Math.trunc(val / 3600)');
    source = source.replace(/~~\(val \/ 60\)/g, 'Math.trunc(val / 60)');
    source = source.replace(/~~val\b/g, 'Math.trunc(val)');
    // Generic patterns for any remaining ~~ usage
    source = source.replace(/~~\(([^)]+)\)/g, 'Math.trunc($1)');
    source = source.replace(/~~([A-Za-z_$][\w$]*)/g, 'Math.trunc($1)');
    fs.writeFileSync(targetFile, source, 'utf8');
    // Add additive test for large value overflow only when patching src/lib/format.ts directly
    if (finding.file.replaceAll('\\', '/') === 'src/lib/format.ts') {
      const additivePath = path.join(worktreeDir, 'src', 'lib', 'format-parse-time.additive.test.ts');
      const additiveContent = `import { describe, expect, test } from 'vitest';
import { parseTime } from './format';

describe('parseTime large value regression (additive)', () => {
  test('parseTime(2147483648) does not overflow 32-bit int', () => {
    expect(parseTime(2147483648)).toEqual({
      days: 24855,
      hours: 3,
      minutes: 14,
      seconds: 8,
      ms: 0,
    });
  });
  test('parseTime(2147483648.5) handles fractional large value', () => {
    expect(parseTime(2147483648.5)).toEqual({
      days: 24855,
      hours: 3,
      minutes: 14,
      seconds: 8,
      ms: 500,
    });
  });
});
`;
      fs.writeFileSync(additivePath, additiveContent, 'utf8');
    }
    return;
  }

  if (finding.ruleId === 'typescript:S7773') {
    const targetFile = path.join(worktreeDir, finding.file);
    let source = fs.readFileSync(targetFile, 'utf8');
    source = source.replace(/(?<!Number\.)\b(parseInt|parseFloat)\s*\(/g, 'Number.$1(');
    fs.writeFileSync(targetFile, source, 'utf8');
    return;
  }

  if (finding.ruleId === 'typescript:S8786') {
    const targetFile = path.join(worktreeDir, finding.file);
    let source = fs.readFileSync(targetFile, 'utf8');
    source = source.replace(
      'value.replace(/\\/+$/, \'\')',
      '(() => { let end = value.length; while (end > 0 && value[end - 1] === \'/\') end--; return value.slice(0, end); })()',
    );
    source = source.replace(
      'key.replace(/\\d+$/, \'\')',
      '(() => { let end = key.length; while (end > 0 && key[end - 1] >= \'0\' && key[end - 1] <= \'9\') end--; return key.slice(0, end); })()',
    );
    // Linear-time scanner for `/\{([^}]+)}/g` path parameter extraction (e.g. src/openapi/coverage.ts, src/openapi/infer.ts)
    source = source.replace(
      '[...path.matchAll(/\\{([^}]+)}/g)].map(match => match[1])',
      '(() => { const params: string[] = []; let i = 0; while (i < path.length) { const start = path.indexOf(\'{\', i); if (start === -1) break; const end = path.indexOf(\'}\', start + 1); if (end === -1) break; if (end > start + 1) params.push(path.slice(start + 1, end)); i = end + 1; } return params; })()',
    );
    source = source.replace(
      '[...path.matchAll(/\\{([^}]+)}/g)].map(match => ({',
      '(() => { const params: string[] = []; let i = 0; while (i < path.length) { const start = path.indexOf(\'{\', i); if (start === -1) break; const end = path.indexOf(\'}\', start + 1); if (end === -1) break; if (end > start + 1) params.push(path.slice(start + 1, end)); i = end + 1; } return params; })().map(name => ({',
    );
    source = source.replace('name: match[1],', 'name,');
    fs.writeFileSync(targetFile, source, 'utf8');
    return;
  }

  if (finding.ruleId === 'typescript:S2871') {
    const targetFile = path.join(worktreeDir, finding.file);
    let source = fs.readFileSync(targetFile, 'utf8');
    source = source.replaceAll('.sort()', '.sort((a, b) => a.localeCompare(b))');
    fs.writeFileSync(targetFile, source, 'utf8');
    return;
  }

  const targetFile = path.join(worktreeDir, 'src', 'lib', 'date.ts');
  const source = fs.readFileSync(targetFile, 'utf8');
  const needle = `  const { startDate, endDate, unit, num, value } = dateRange;

  const change = num * offset;
  const { add } = DATE_FUNCTIONS[unit];
  const { unit: originalUnit } = parseDateValue(value) || {};`;

  const replacement = `  const { startDate, endDate, unit, num, value } = dateRange;

  const { unit: originalUnit } = parseDateValue(value) || {};
  const hasNumericCount = typeof num === 'number' && Number.isFinite(num);

  if (!originalUnit && !hasNumericCount) {
    const spanMs = endDate.getTime() - startDate.getTime();
    const deltaMs = spanMs > 0 ? spanMs * offset : 0;
    return {
      ...dateRange,
      startDate: new Date(startDate.getTime() + deltaMs),
      endDate: new Date(endDate.getTime() + deltaMs),
      offset,
      value,
      unit,
      num,
    };
  }

  const effectiveNum = hasNumericCount ? num : 1;
  const change = effectiveNum * offset;
  const { add } = DATE_FUNCTIONS[unit] || DATE_FUNCTIONS.day;`;

  if (!source.includes(needle)) {
    // Already patched or slightly different formatting
    const fallbackNeedle = 'const change = num * offset;';
    if (!source.includes(fallbackNeedle)) {
      throw new Error('Deterministic test patch could not locate getOffsetDateRange target line.');
    }
    const patched = source.replace(
      fallbackNeedle,
      `const { unit: _origUnit } = parseDateValue(value) || {};
  if (!_origUnit && (typeof num !== 'number' || !Number.isFinite(num))) {
    const spanMs = endDate.getTime() - startDate.getTime();
    const deltaMs = spanMs * offset;
    return {
      ...dateRange,
      startDate: new Date(startDate.getTime() + deltaMs),
      endDate: new Date(endDate.getTime() + deltaMs),
      offset,
      value,
      unit,
      num,
    };
  }
  const change = (typeof num === 'number' && Number.isFinite(num) ? num : 1) * offset;`,
    );
    fs.writeFileSync(targetFile, patched, 'utf8');
  } else {
    fs.writeFileSync(targetFile, source.replace(needle, replacement), 'utf8');
  }

  // Also add an additive regression test (permitted by protected-tests policy)
  const additivePath = path.join(worktreeDir, 'src', 'lib', 'date-offset-range.additive.test.ts');
  const additiveContent = `import { describe, expect, test } from 'vitest';
import { getDateRangeValue, getOffsetDateRange, isInvalidDate, parseDateRange } from './date';

describe('getOffsetDateRange explicit range regression (additive)', () => {
  test('shifts explicit range forward and backward without NaN Invalid Date', () => {
    const start = new Date('2026-01-01T00:00:00.000Z');
    const end = new Date('2026-01-11T00:00:00.000Z');
    const range = parseDateRange(getDateRangeValue(start, end));
    const forward = getOffsetDateRange(range, 1);
    const backward = getOffsetDateRange(range, -1);

    expect(isInvalidDate(forward.startDate)).toBe(false);
    expect(isInvalidDate(forward.endDate)).toBe(false);
    expect(forward.startDate.getTime()).toBeGreaterThan(start.getTime());
    expect(forward.endDate.getTime() - forward.startDate.getTime()).toBe(end.getTime() - start.getTime());

    expect(isInvalidDate(backward.startDate)).toBe(false);
    expect(isInvalidDate(backward.endDate)).toBe(false);
    expect(backward.startDate.getTime()).toBeLessThan(start.getTime());
  });
});
`;
  fs.writeFileSync(additivePath, additiveContent, 'utf8');
}

async function runSingleTirionAttempt(params: {
  readonly worktreeDir: string;
  readonly prompt: string;
  readonly resultJsonPath: string;
  readonly providerProfile: string;
  readonly model: string;
  readonly maxModelRequests: number;
  readonly timeoutSec: number;
  readonly sessionCostCapUsd: number;
  readonly processRegistry: ProcessTreeRegistry;
  readonly abortSignal?: AbortSignal;
}): Promise<{
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly parsedResult: ParsedTirionResultJson | null;
  readonly stderrSnippet: string;
}> {
  const workerEnv = buildIsolatedWorkerEnv(process.env, {
    TZ: 'UTC',
    TIRION_BUILD_PROVIDER_PROFILE: params.providerProfile,
    TIRION_SESSION_COST_CAP_USD: params.sessionCostCapUsd.toFixed(4),
  });

  const args = [
    '-C',
    params.worktreeDir,
    '--build-base-model',
    params.model,
    '--mode',
    'build',
    '--access',
    'workspace',
    '--shell-sandbox',
    'required',
    '--allow-tool',
    'read_*',
    '--allow-tool',
    '*edit*',
    '--allow-tool',
    'write_file',
    '--allow-tool',
    'apply_*',
    '--allow-tool',
    'list_*',
    '--allow-tool',
    'glob*',
    '--allow-tool',
    'grep*',
    '--allow-tool',
    'search*',
    '--allow-tool',
    'find_*',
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
    String(params.maxModelRequests),
    '--timeout',
    String(params.timeoutSec),
    '--prompt-permission-mode',
    'fail-on-ask',
    '--format',
    'result-json',
    '--result-file',
    params.resultJsonPath,
    '--prompt',
    params.prompt,
  ];

  fs.mkdirSync(path.dirname(params.resultJsonPath), { recursive: true });

  return new Promise((resolve) => {
    const child = spawn(resolveExecutable('tirion'), args, {
      cwd: params.worktreeDir,
      env: workerEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    params.processRegistry.register(child);

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const onAbort = () => {
      aborted = true;
      if (child.pid !== undefined) {
        void terminateProcessTree(child.pid, { reason: 'tirion-attempt-abort-signal' });
      }
    };
    if (params.abortSignal) {
      if (params.abortSignal.aborted) {
        onAbort();
      } else {
        params.abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    }

    // Outer watchdog slightly above Tirion's internal --timeout to guarantee Windows tree cleanup
    const hardTimer = setTimeout(async () => {
      timedOut = true;
      if (child.pid !== undefined) {
        await terminateProcessTree(child.pid, { reason: 'tirion-attempt-hard-timeout' });
      }
    }, (params.timeoutSec + 20) * 1000);

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      params.abortSignal?.removeEventListener('abort', onAbort);
      if (child.pid !== undefined) {
        params.processRegistry.unregister(child.pid);
      }

      let parsedResult: ParsedTirionResultJson | null = null;
      if (fs.existsSync(params.resultJsonPath)) {
        try {
          parsedResult = JSON.parse(fs.readFileSync(params.resultJsonPath, 'utf8')) as ParsedTirionResultJson;
        } catch {
          parsedResult = null;
        }
      }
      if (!parsedResult && stdout.trim()) {
        // Fallback: parse last JSON line from stdout
        const lines = stdout.trim().split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i].trim();
          if (line.startsWith('{') && line.endsWith('}')) {
            try {
              parsedResult = JSON.parse(line) as ParsedTirionResultJson;
              break;
            } catch {
              // continue
            }
          }
        }
      }

      resolve({
        exitCode,
        timedOut,
        aborted,
        parsedResult,
        stderrSnippet: redactSecrets(stderr.slice(-1500)),
      });
    };

    child.on('error', (err) => {
      stderr += `\nspawn error: ${err.message}`;
      finish(-1);
    });

    child.on('close', (code) => {
      finish(code);
    });
  });
}

/**
 * Runs bounded headless repair attempts inside the clean local worktree with:
 *  - Evidence-outside-worktree enforcement
 *  - Protected-test pre/post SHA-256 verification (additive tests allowed)
 *  - SQLite WAL prelaunch spend reservation BEFORE every worker launch
 *  - Isolated worker environment (fail closed against credential leaks)
 *  - Windows process-tree cleanup on timeout/abort
 */
export async function executeBoundedRepair(options: TirionRepairOptions): Promise<RepairOutcome> {
  assertEvidenceOutsideWorktree(options.evidence.evidenceDir, options.worktreeDir);

  // Preserve unknown spend and count interrupted launches against the attempt limit.
  const previousLaunches = options.ledger.getSpendSummary(options.runId).attemptsUsed;

  // Reset worktree to clean baseCommit BEFORE snapshotting protected tests so partial edits
  // from a previously killed/interrupted attempt never corrupt the protected-test baseline.
  resetWorktreeHard(options.worktreeDir, options.baseCommit);
  const protectedSnapshot = snapshotProtectedTests(options.worktreeDir);
  const attempts: RepairAttemptRecord[] = [...options.ledger.getRepairAttempts(options.runId)];
  let previousFeedback: string | null = null;
  let lastAudit: ProtectedTestAudit = verifyProtectedTestsIntegrity(
    options.worktreeDir,
    protectedSnapshot,
  );

  for (let attemptIndex = previousLaunches + 1; attemptIndex <= options.maxAttempts; attemptIndex++) {
    if (options.abortSignal?.aborted) {
      break;
    }

    // Reset worktree to clean baseCommit before each attempt
    resetWorktreeHard(options.worktreeDir, options.baseCommit);

    // 1. SQLite WAL PRELAUNCH RESERVATION (atomic BEGIN IMMEDIATE)
    const reservation = options.ledger.reservePrelaunchSpend({
      runId: options.runId,
      attemptIndex,
      reserveUsd: options.perAttemptReserveUsd,
      maxBudgetUsd: options.maxBudgetUsd,
      maxAttempts: options.maxAttempts,
      shiftBudgetCapUsd: options.shiftBudgetCapUsd,
    });

    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const resultJsonPath = path.join(
      options.stateDir,
      'tirion-results',
      `${options.runId}-attempt-${attemptIndex}.json`,
    );

    let exitCode: number | null = 0;
    let tirionSessionId: string | null = null;
    let usage: TirionUsageMetrics | null = null;
    let attemptStatus: RepairAttemptRecord['status'] = 'failed';
    let errorSummary: string | null = null;

    try {
      if (options.repairDriver === 'deterministic_test_patch') {
        applyDeterministicTestPatch(options.worktreeDir, options.analysis.selectedFinding);
        tirionSessionId = `deterministic_test_attempt_${attemptIndex}`;
        usage = {
          inputTokens: 0,
          outputTokens: 0,
          estimatedUsd: 0.001,
          estimatedUsdMicros: 1000,
          modelSteps: 1,
          toolCalls: 1,
          provider: 'deterministic_test_patch',
          model: 'test-double',
          sandboxDegraded: false,
          approvalBypass: false,
        };
        exitCode = 0;
      } else {
        const prompt = buildRepairPrompt(options.analysis, attemptIndex, previousFeedback);
        const run = await runSingleTirionAttempt({
          worktreeDir: options.worktreeDir,
          prompt,
          resultJsonPath,
          providerProfile: options.tirionProviderProfile,
          model: options.tirionModel,
          maxModelRequests: options.maxModelRequests,
          timeoutSec: options.attemptTimeoutSec,
          sessionCostCapUsd: reservation.reservedUsd,
          processRegistry: options.processRegistry,
          abortSignal: options.abortSignal,
        });

        exitCode = run.exitCode;
        tirionSessionId = run.parsedResult?.session_id ?? null;
        usage = parseTirionUsage(run.parsedResult);

        if (run.aborted) {
          attemptStatus = 'aborted';
          errorSummary = 'Tirion attempt aborted by controller timeout or shutdown signal.';
        } else if (run.timedOut || exitCode === 143) {
          attemptStatus = 'timeout';
          errorSummary = `Tirion attempt timed out (exit ${exitCode}).`;
        } else if (run.parsedResult?.error) {
          errorSummary = redactSecrets(run.parsedResult.error);
        } else if (exitCode !== 0 || run.parsedResult?.exit_code !== 0 ||
                   !run.parsedResult.session_id || run.parsedResult.incomplete ||
                   run.parsedResult.sandbox_degraded !== false || run.parsedResult.approval_bypass !== false ||
                   !usage) {
          errorSummary = run.stderrSnippet || "Tirion incomplete, unaccounted, or sandbox not confirmed";
        }
      }

      // 2. Enforce protected-test invariants (fail closed if any pre-existing test was modified/deleted)
      lastAudit = verifyProtectedTestsIntegrity(options.worktreeDir, protectedSnapshot);
      const changedFiles = getWorktreeChangedFiles(options.worktreeDir);

      if (!lastAudit.passed) {
        attemptStatus = 'policy_blocked';
        errorSummary = `Protected test violation: modified=[${lastAudit.modifiedFiles.join(', ')}], deleted=[${lastAudit.deletedFiles.join(', ')}]`;
        previousFeedback = errorSummary;
        options.ledger.settleSpendReservation(
          reservation.reservationId,
          usage?.estimatedUsd ?? reservation.reservedUsd,
          'failed',
        );
      } else if (errorSummary || exitCode !== 0 || changedFiles.length === 0) {
        attemptStatus = 'failed';
        errorSummary = errorSummary ?? 'Worker exited without making any changes in the worktree.';
        previousFeedback = errorSummary;
        options.ledger.settleSpendReservation(
          reservation.reservationId,
          usage?.estimatedUsd ?? reservation.reservedUsd,
          'failed',
        );
      } else {
        // 3. Optional quick verification before committing so bounded retry can self-correct
        const allowedTargets =
          options.analysis.selectedFinding.workLane === 'lane_b_flaky_test' &&
          options.analysis.selectedFinding.flakyDiagnosis?.targetSourceFiles.length
            ? options.analysis.selectedFinding.flakyDiagnosis.targetSourceFiles
            : [options.analysis.selectedFinding.file];
        let verified = true;
        if (options.quickVerify) {
          validateRepairScope({
            worktreeDir: options.worktreeDir,
            baseCommit: options.baseCommit,
            targetFile: options.analysis.selectedFinding.file,
            allowedTargetFiles: allowedTargets,
          });
          const check = await options.quickVerify(options.worktreeDir);
          verified = check.passed;
          if (!verified) {
            attemptStatus = 'failed';
            errorSummary = `Independent evidence verification failed after attempt ${attemptIndex}: ${check.output.slice(0, 600)}`;
            previousFeedback = errorSummary;
            options.ledger.settleSpendReservation(
              reservation.reservationId,
              usage?.estimatedUsd ?? reservation.reservedUsd,
              'failed',
            );
          }
        }

        if (verified) {
          // Lane A: Include the SHA-256-verified frozen additive regression test in the PR commit
          // strictly AFTER Tirion finishes editing production code, ONLY when it is marked
          // commitToPr === true and verified free of wall-clock / performance.now() timing assertions.
          let stagedAdditiveTestPath: string | undefined;
          const laneAProv = options.evidence.additiveTestProvenance;
          if (
            laneAProv?.validation.passed &&
            laneAProv.commitToPr === true &&
            fs.existsSync(laneAProv.frozenTestPath)
          ) {
            const actualSha = sha256File(laneAProv.frozenTestPath);
            if (actualSha !== laneAProv.frozenTestSha256) {
              throw new Error('Frozen Lane A additive test SHA-256 mismatch prior to PR staging.');
            }
            const frozenTestSource = fs.readFileSync(laneAProv.frozenTestPath, 'utf8');
            const timingCheck = validatePrAdditiveTestNoTimingAssertions(frozenTestSource);
            if (!timingCheck.ok) {
              throw new Error(
                `Refusing to stage timing-based Lane A test into PR commit: ${timingCheck.reason}`,
              );
            }
            const dstAdditive = path.join(options.worktreeDir, laneAProv.proposedPrTestPath);
            if (!fs.existsSync(dstAdditive)) {
              fs.mkdirSync(path.dirname(dstAdditive), { recursive: true });
              fs.writeFileSync(dstAdditive, frozenTestSource, 'utf8');
              stagedAdditiveTestPath = laneAProv.proposedPrTestPath;
              lastAudit = verifyProtectedTestsIntegrity(options.worktreeDir, protectedSnapshot);
              if (!lastAudit.passed) {
                throw new Error('Protected test audit failed after staging Lane A additive test.');
              }
            }
          }

          // Temporarily unlink the Windows node_modules junction around `git add` so git does not
          // reject the ignored junction path, then restore it in finally.
          unlinkNodeModulesJunction(options.worktreeDir);
          let committed: ReturnType<typeof commitLocalRepair>;
          try {
            const _f = options.analysis.selectedFinding;
            const _commitMsg = _f.ruleId === 'typescript:S7767'
              ? `fix(format): replace ~~ with Math.trunc in parseTime (${_f.ruleId})`
              : (_f.findingId === 'UMAMI-DATE-001' || _f.ruleId === 'ts-strict-null-arithmetic/optional-num-nan')
              ? `fix(date): resolve ${_f.findingId} (${_f.symbol} NaN on explicit range)`
              : `fix(${path.posix.basename(_f.file, path.posix.extname(_f.file))}): resolve ${_f.ruleId} in ${_f.symbol}`;
            committed = commitLocalRepair({
              worktreeDir: options.worktreeDir,
              baseCommit: options.baseCommit,
              message: _commitMsg,
              targetFile: _f.file,
              allowedTargetFiles: allowedTargets,
              allowedAdditiveTestPath: stagedAdditiveTestPath,
            });
          } finally {
            linkNodeModulesReadOnly(options.analysis.repoRoot, options.worktreeDir);
          }

          attemptStatus = 'succeeded';
          errorSummary = null;
          options.ledger.settleSpendReservation(
            reservation.reservationId,
            usage?.estimatedUsd ?? reservation.reservedUsd,
            'settled',
          );

          const endedAt = new Date().toISOString();
          const record: RepairAttemptRecord = {
            attemptIndex,
            reservationId: reservation.reservationId,
            tirionSessionId,
            status: 'succeeded',
            exitCode,
            durationMs: Date.now() - startMs,
            usage,
            worktreeHead: committed.headCommit,
            changedFiles: committed.changedFiles,
            errorSummary: null,
            resultJsonPath: fs.existsSync(resultJsonPath) ? resultJsonPath : null,
            startedAt,
            endedAt,
          };
          options.ledger.recordRepairAttempt(options.runId, record);
          attempts.push(record);

          const spend = options.ledger.getSpendSummary(options.runId);
          return {
            succeeded: true,
            baseCommit: options.baseCommit,
            headCommit: committed.headCommit,
            branchName: options.branchName,
            worktreeDir: options.worktreeDir,
            patchSha256: committed.patchSha256,
            diffStat: committed.diffStat,
            attempts,
            totalCostUsd: spend.totalSettledUsd,
            protectedTestsAudit: lastAudit,
          };
        }
      }

      const endedAt = new Date().toISOString();
      const failedRecord: RepairAttemptRecord = {
        attemptIndex,
        reservationId: reservation.reservationId,
        tirionSessionId,
        status: attemptStatus,
        exitCode,
        durationMs: Date.now() - startMs,
        usage,
        worktreeHead: null,
        changedFiles,
        errorSummary,
        resultJsonPath: fs.existsSync(resultJsonPath) ? resultJsonPath : null,
        startedAt,
        endedAt,
      };
      options.ledger.recordRepairAttempt(options.runId, failedRecord);
      attempts.push(failedRecord);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      options.ledger.settleSpendReservation(
        reservation.reservationId,
        usage?.estimatedUsd ?? reservation.reservedUsd,
        'failed',
      );
      const endedAt = new Date().toISOString();
      const errRecord: RepairAttemptRecord = {
        attemptIndex,
        reservationId: reservation.reservationId,
        tirionSessionId,
        status: 'aborted',
        exitCode: -1,
        durationMs: Date.now() - startMs,
        usage,
        worktreeHead: null,
        changedFiles: [],
        errorSummary: msg,
        resultJsonPath: fs.existsSync(resultJsonPath) ? resultJsonPath : null,
        startedAt,
        endedAt,
      };
      options.ledger.recordRepairAttempt(options.runId, errRecord);
      attempts.push(errRecord);
      previousFeedback = msg;
    }
  }

  const spend = options.ledger.getSpendSummary(options.runId);
  return {
    succeeded: false,
    baseCommit: options.baseCommit,
    headCommit: null,
    branchName: options.branchName,
    worktreeDir: options.worktreeDir,
    patchSha256: null,
    diffStat: '',
    attempts,
    totalCostUsd: spend.totalSettledUsd,
    protectedTestsAudit: lastAudit,
  };
}
