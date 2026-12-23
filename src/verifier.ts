import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inferLegacyEvidenceKind, verifyFrozenEvidenceIntegrity } from './evidence-freezer.js';
import { resolveExecutable } from './executable-resolver.js';
import { compareCompilerObservations, type CompilerObservation } from './sonar-compiler.js';
import { isBugRule, STATIC_METHOD } from './sonar-bug-target.js';
import {
  assertEvidenceOutsideWorktree,
  buildIsolatedWorkerEnv,
  redactSecrets,
} from './isolation.js';
import {
  VERIFIER_VERSION,
  type DifferentialReplayResult,
  type FrozenEvidenceBundle,
  type LiveV8CoverageEvidence,
  type ProtectedTestAudit,
  type ReplayCheckResult,
  type RerunStatisticsEvidence,
  type StaticFinding,
} from './types.js';
import { classifyVitestRun, NOT_RUN_EXIT_CODE, additiveOutcome, publicOutcome, rejects } from './crew/honest.js';
import type { TestOutcome } from './crew/messages.js';
import { ProcessTreeRegistry, terminateProcessTree } from './win-process-tree.js';
import {
  checkoutDetachedReplayWorktree,
  removeWorktree,
} from './worktree-manager.js';

export interface VitestRunResult {
  /** True only when `outcome` is `pass`. */
  readonly passed: boolean;
  readonly outcome: TestOutcome;
  readonly reason?: string;
  readonly exitCode: number;
  readonly output: string;
  readonly durationMs: number;
}

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function resolveTsxCliPath(): string {
  const local = path.join(PACKAGE_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (fs.existsSync(local)) return local;
  throw new Error(`Unable to locate tsx CLI at ${local}`);
}

function resolveVitestCliPath(worktreeDir: string): string | null {
  const worktreeVitest = path.join(worktreeDir, 'node_modules', 'vitest', 'vitest.mjs');
  if (fs.existsSync(worktreeVitest)) return worktreeVitest;
  const localVitest = path.join(PACKAGE_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
  if (fs.existsSync(localVitest)) return localVitest;
  return null;
}

interface SubprocessRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

async function runTrackedNodeCommand(params: {
  readonly args: string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly timeoutMs: number;
  readonly processRegistry: ProcessTreeRegistry;
  readonly stdin?: string;
}): Promise<SubprocessRunResult> {
  params.processRegistry.throwIfAborted();
  const start = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, params.args, {
      cwd: params.cwd,
      env: params.env,
      stdio: [params.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    params.processRegistry.register(child);

    let stdout = '';
    let stderr = '';
    let done = false;

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const timer = setTimeout(async () => {
      stderr += `\n[nightwatch] command timed out after ${params.timeoutMs}ms`;
      if (child.pid !== undefined) {
        await terminateProcessTree(child.pid, { reason: 'verifier-command-timeout' });
      }
    }, params.timeoutMs);

    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.pid !== undefined) {
        params.processRegistry.unregister(child.pid);
      }
      resolve({
        exitCode: code ?? -1,
        stdout: redactSecrets(stdout),
        stderr: redactSecrets(stderr),
        durationMs: Date.now() - start,
      });
    };

    child.on('error', (err) => {
      stderr += `\nspawn error: ${err.message}`;
      finish(-1);
    });
    child.on('close', (code) => {
      finish(code);
    });
    if (child.stdin) {
      // A worker that exits before consuming its request is reported by its exit status/output.
      child.stdin.on('error', () => {});
      child.stdin.end(params.stdin);
    }
  });
}

function frozenCompilerFinding(evidence: FrozenEvidenceBundle): StaticFinding | undefined {
  if (evidence.evidenceKind !== 'static_recheck' || !evidence.files.some((f) => f.relativePath === 'finding.json')) return;
  const { selectedFinding, baseCommit, staticMethod } = JSON.parse(
    fs.readFileSync(path.join(evidence.evidenceDir, 'finding.json'), 'utf8'),
  ) as { selectedFinding?: StaticFinding; baseCommit?: string; staticMethod?: string };
  // Previously frozen S6638 bundles keep their historical script and evidence semantics.
  if (baseCommit === evidence.baseCommit && staticMethod === STATIC_METHOD && isBugRule(selectedFinding?.ruleId ?? '')) {
    return selectedFinding;
  }
}

async function compilerEvidence(params: {
  worktreeDir: string; evidence: FrozenEvidenceBundle; processRegistry: ProcessTreeRegistry;
  compilerPhase?: 'base' | 'head'; changedTypeScriptFiles?: readonly string[]; timeoutMs?: number;
}, finding: StaticFinding): Promise<EvidenceRun> {
  const worker = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './sonar-compiler-worker.ts' : './sonar-compiler-worker.js', import.meta.url));
  const result = await runTrackedNodeCommand({
    args: worker.endsWith('.ts') ? [resolveTsxCliPath(), worker] : [worker],
    cwd: params.worktreeDir, env: buildIsolatedWorkerEnv(process.env, { TZ: 'UTC' }),
    stdin: JSON.stringify({ finding, base: params.compilerPhase === 'base', changedFiles: params.changedTypeScriptFiles ?? [] }),
    timeoutMs: params.timeoutMs ?? 60_000, processRegistry: params.processRegistry,
  });
  let compilerObservation: CompilerObservation | undefined;
  if (result.exitCode === 0) {
    try { compilerObservation = JSON.parse(result.stdout) as CompilerObservation; } catch { /* worker output unavailable */ }
  }
  const unavailable = `TypeScript worker did not complete (exit ${result.exitCode}): ${result.stderr.slice(-800)}`;
  compilerObservation ??= { method: STATIC_METHOD, types: 'project types not loaded', diagnostics: [], suppressions: [],
    diagnosticsUnavailable: unavailable, check: { status: 'not_run', reason: unavailable } };
  const { check, types } = compilerObservation;
  const passed = check.status === 'fixed';
  const exitCode = passed ? 0 : check.status === 'defect' ? 1 : check.status === 'not_run' ? -1 : 2;
  return { passed, exitCode, durationMs: result.durationMs, compilerObservation, output: JSON.stringify({
    findingId: params.evidence.findingId, evidenceKind: 'static_recheck', method: STATIC_METHOD, types,
    total: 1, passed: passed ? 1 : 0, failed: passed ? 0 : 1,
    results: [{ kind: 'defect', passed, ...(!passed ? { error: check.reason } : {}) }],
  }) };
}

interface EvidenceRun {
  passed: boolean;
  exitCode: number;
  output: string;
  durationMs: number;
  compilerObservation?: CompilerObservation;
}

/**
 * Runs the frozen independent evidence script (located OUTSIDE the worktree) against a
 * specific worktree checkout using `tsx` and UTC timezone.
 */
export async function runIndependentEvidenceCheck(params: {
  readonly worktreeDir: string;
  readonly evidence: FrozenEvidenceBundle;
  readonly processRegistry: ProcessTreeRegistry;
  readonly timeoutMs?: number;
  readonly compilerPhase?: 'base' | 'head';
  readonly changedTypeScriptFiles?: readonly string[];
}): Promise<EvidenceRun> {
  assertEvidenceOutsideWorktree(params.evidence.evidenceDir, params.worktreeDir);
  const integrity = verifyFrozenEvidenceIntegrity(params.evidence);
  if (!integrity.valid) {
    return {
      passed: false,
      exitCode: 99,
      output: `Frozen evidence integrity check failed: ${integrity.reason}`,
      durationMs: 0,
    };
  }

  const finding = frozenCompilerFinding(params.evidence);
  if (finding) return compilerEvidence(params, finding);

  const tsxCli = resolveTsxCliPath();
  const tsconfigPath = path.join(params.worktreeDir, 'tsconfig.json');
  const args = fs.existsSync(tsconfigPath)
    ? [tsxCli, '--tsconfig', tsconfigPath, params.evidence.reproTestPath]
    : [tsxCli, params.evidence.reproTestPath];

  const baseEnv = buildIsolatedWorkerEnv(process.env, { TZ: 'UTC' });
  const env: Record<string, string> = {
    ...baseEnv,
    NIGHTWATCH_TARGET_WORKTREE: path.resolve(params.worktreeDir),
  };

  const res = await runTrackedNodeCommand({
    args,
    cwd: params.worktreeDir,
    env,
    timeoutMs: params.timeoutMs ?? 60_000,
    processRegistry: params.processRegistry,
  });

  const stdoutTrimmed = res.stdout.trim();
  const stderrTrimmed = res.stderr.trim();
  // Preserve pure JSON stdout when present so Node deprecation warnings on stderr
  // (e.g. DEP0040 punycode in Umami format.ts) do not corrupt structured evidence output.
  let output = [stdoutTrimmed, stderrTrimmed].filter(Boolean).join('\n');
  if (stdoutTrimmed.startsWith('{') && stdoutTrimmed.endsWith('}')) {
    try {
      JSON.parse(stdoutTrimmed);
      output = stdoutTrimmed;
    } catch {
      // keep combined output for diagnostics
    }
  }
  return {
    passed: res.exitCode === 0,
    exitCode: res.exitCode,
    output: output.slice(-4000),
    durationMs: res.durationMs,
  };
}

/**
 * Runs Umami's public protected test file(s) under `TZ=UTC` (per independent timezone audit).
 */
export async function runVitestFiles(params: {
  readonly worktreeDir: string;
  readonly testFiles: readonly string[];
  readonly processRegistry: ProcessTreeRegistry;
  readonly timeoutMs?: number;
}): Promise<VitestRunResult> {
  const notRunResult = (reason: string): VitestRunResult => ({
    passed: false,
    outcome: 'not_run',
    reason,
    exitCode: NOT_RUN_EXIT_CODE,
    output: `Not run: ${reason}`,
    durationMs: 0,
  });
  if (params.testFiles.length === 0) return notRunResult('no public test files selected');

  const existing = params.testFiles.filter((rel) =>
    fs.existsSync(path.join(params.worktreeDir, rel)),
  );
  if (existing.length === 0) {
    return notRunResult('none of the selected test files exist at this commit');
  }

  const vitestCli = resolveVitestCliPath(params.worktreeDir);
  if (!vitestCli) {
    return notRunResult('Vitest CLI not available in worktree or harness');
  }

  const env = buildIsolatedWorkerEnv(process.env, { TZ: 'UTC', NODE_ENV: 'test' });
  const res = await runTrackedNodeCommand({
    args: [vitestCli, 'run', ...existing, '--no-color'],
    cwd: params.worktreeDir,
    env,
    timeoutMs: params.timeoutMs ?? 90_000,
    processRegistry: params.processRegistry,
  });

  const stdoutTrimmed = res.stdout.trim();
  const stderrTrimmed = res.stderr.trim();
  // Preserve pure JSON stdout when present so Node deprecation warnings on stderr
  // (e.g. DEP0040 punycode in Umami format.ts) do not corrupt structured evidence output.
  let output = [stdoutTrimmed, stderrTrimmed].filter(Boolean).join('\n');
  if (stdoutTrimmed.startsWith('{') && stdoutTrimmed.endsWith('}')) {
    try {
      JSON.parse(stdoutTrimmed);
      output = stdoutTrimmed;
    } catch {
      // keep combined output for diagnostics
    }
  }
  // A spawn error, a timeout, or a run that collected no tests is not_run, never a pass and never a candidate failure.
  const judged = classifyVitestRun({ exitCode: res.exitCode, output });
  return {
    passed: judged.outcome === 'pass',
    outcome: judged.outcome,
    ...(judged.reason ? { reason: judged.reason } : {}),
    exitCode: judged.outcome === 'not_run' && res.exitCode === 0 ? NOT_RUN_EXIT_CODE : res.exitCode,
    output: output.slice(-4000),
    durationMs: res.durationMs,
  };
}

/**
 * Captures live V8 line/statement coverage for a target file by running public tests
 * with Vitest V8 coverage directed into a fresh external directory outside the repo.
 */
export async function captureLiveV8Coverage(params: {
  readonly worktreeDir: string;
  readonly reportsDirectory: string;
  readonly testFile: string;
  readonly targetFile: string;
  readonly findingLine: number;
  readonly processRegistry: ProcessTreeRegistry;
}): Promise<LiveV8CoverageEvidence> {
  const reportsDirectory = path.resolve(params.reportsDirectory);
  fs.mkdirSync(reportsDirectory, { recursive: true });

  const vitestCli = resolveVitestCliPath(params.worktreeDir);
  if (!vitestCli) {
    return {
      available: false,
      targetFile: params.targetFile,
      findingLine: params.findingLine,
      lineHits: null,
      statementHitsAtLine: null,
      coveredStatements: 0,
      totalStatements: 0,
      reportsDirectory,
      detail: 'Vitest CLI unavailable for live V8 coverage.',
    };
  }

  const env = buildIsolatedWorkerEnv(process.env, { TZ: 'UTC', NODE_ENV: 'test' });
  const res = await runTrackedNodeCommand({
    args: [
      vitestCli,
      'run',
      params.testFile,
      '--coverage',
      `--coverage.include=${params.targetFile}`,
      '--coverage.reporter=json',
      `--coverage.reportsDirectory=${reportsDirectory}`,
      '--no-color',
    ],
    cwd: params.worktreeDir,
    env,
    timeoutMs: 90_000,
    processRegistry: params.processRegistry,
  });

  const covJsonPath = path.join(reportsDirectory, 'coverage-final.json');
  if (res.exitCode !== 0 || !fs.existsSync(covJsonPath)) {
    return {
      available: false,
      targetFile: params.targetFile,
      findingLine: params.findingLine,
      lineHits: null,
      statementHitsAtLine: null,
      coveredStatements: 0,
      totalStatements: 0,
      reportsDirectory,
      detail: `V8 coverage unavailable (exit=${res.exitCode}): ${(res.stderr || res.stdout).slice(-300)}`,
    };
  }

  const raw = JSON.parse(fs.readFileSync(covJsonPath, 'utf8')) as Record<
    string,
    {
      statementMap: Record<string, { start: { line: number }; end: { line: number } }>;
      s: Record<string, number>;
    }
  >;

  const normTarget = params.targetFile.replace(/\\/g, '/');
  const entry = Object.entries(raw).find(([fileKey]) =>
    fileKey.replace(/\\/g, '/').endsWith(normTarget),
  )?.[1];

  if (!entry) {
    return {
      available: false,
      targetFile: params.targetFile,
      findingLine: params.findingLine,
      lineHits: null,
      statementHitsAtLine: null,
      coveredStatements: 0,
      totalStatements: 0,
      reportsDirectory,
      detail: `Coverage JSON generated but did not contain ${normTarget}.`,
    };
  }

  const statementIds = Object.keys(entry.statementMap);
  const coveredStatements = statementIds.filter((id) => (entry.s[id] ?? 0) > 0).length;
  const matchingIds = statementIds.filter((id) => {
    const loc = entry.statementMap[id];
    return loc.start.line <= params.findingLine && loc.end.line >= params.findingLine;
  });

  const hits = matchingIds.map((id) => entry.s[id] ?? 0);
  const statementHitsAtLine = hits.length > 0 ? Math.max(...hits) : 0;

  return {
    available: true,
    targetFile: params.targetFile,
    findingLine: params.findingLine,
    lineHits: statementHitsAtLine,
    statementHitsAtLine,
    coveredStatements,
    totalStatements: statementIds.length,
    reportsDirectory,
    detail: `Live V8 coverage confirmed ${params.testFile} executes ${params.targetFile}:${params.findingLine} ${statementHitsAtLine} time(s) (${coveredStatements}/${statementIds.length} statements covered).`,
  };
}

function matchesEvidence(findingId: string, raw: string, baseline: boolean): boolean {
  try {
    const data = JSON.parse(raw) as {
      findingId?: string;
      total?: number;
      passed?: number;
      failed?: number;
      results?: Array<{ kind?: 'defect' | 'regression'; passed: boolean; error?: string }>;
    };
    if (data.findingId !== findingId || typeof data.total !== 'number' || data.total < 1 ||
        !Array.isArray(data.results) || data.results.length !== data.total) return false;
    const results = data.results;
    if (!baseline) return data.failed === 0 && data.passed === data.total && results.every((r) => r.passed === true);
    const defects = results.filter((r, i) => r.kind !== undefined ? r.kind === 'defect' : i < results.length - 1);
    const regressions = results.filter((r, i) => r.kind !== undefined ? r.kind === 'regression' : i === results.length - 1);
    return defects.length >= 1 &&
      defects.every((r) => r.passed === false && typeof r.error === 'string' && r.error.length > 0) &&
      regressions.every((r) => r.passed === true);
  } catch {
    return false;
  }
}

/** A worker crash, import error, timeout or passing check is not reproduction. */
export function reproducesFrozenFinding(findingId: string, exitCode: number, output: string): boolean {
  return exitCode === 1 && matchesEvidence(findingId, output, true);
}

async function verifySingleCommit(params: {
  readonly commit: string;
  readonly role: 'base' | 'head';
  readonly mirrorDir: string;
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly evidence: FrozenEvidenceBundle;
  readonly publicTestFiles: readonly string[];
  readonly additiveTestFiles: readonly string[];
  readonly changedTypeScriptFiles?: readonly string[];
  readonly processRegistry: ProcessTreeRegistry;
}): Promise<ReplayCheckResult> {
  const startMs = Date.now();
  const checkoutDir = checkoutDetachedReplayWorktree({
    mirrorDir: params.mirrorDir,
    repoRoot: params.repoRoot,
    stateDir: params.stateDir,
    commit: params.commit,
    tag: `replay-${params.role}`,
  });

  try {
    const evCheck = await runIndependentEvidenceCheck({
      worktreeDir: checkoutDir,
      evidence: params.evidence,
      compilerPhase: params.role,
      changedTypeScriptFiles: params.changedTypeScriptFiles,
      processRegistry: params.processRegistry,
    });

    const pubCheck = await runVitestFiles({
      worktreeDir: checkoutDir,
      testFiles: params.publicTestFiles,
      processRegistry: params.processRegistry,
    });

    const additiveToRun = params.role === 'head' ? params.additiveTestFiles : [];
    const addCheck =
      additiveToRun.length > 0
        ? await runVitestFiles({
            worktreeDir: checkoutDir,
            testFiles: additiveToRun,
            processRegistry: params.processRegistry,
          })
        : ({
            passed: false,
            outcome: 'not_run',
            reason: 'no additive tests to run',
            exitCode: NOT_RUN_EXIT_CODE,
            output: 'Not run: no additive tests to run',
            durationMs: 0,
          } satisfies VitestRunResult);

    return {
      commit: params.commit,
      role: params.role,
      independentEvidencePassed: evCheck.passed,
      independentEvidenceExitCode: evCheck.exitCode,
      independentEvidenceOutput: evCheck.output,
      ...(evCheck.compilerObservation ? { compilerObservation: evCheck.compilerObservation } : {}),
      publicTestsPassed: pubCheck.passed,
      publicTestsOutcome: pubCheck.outcome,
      ...(pubCheck.reason ? { publicTestsNotRunReason: pubCheck.reason } : {}),
      publicTestsExitCode: pubCheck.exitCode,
      publicTestsSummary: pubCheck.output,
      additiveTestsRun: additiveToRun,
      additiveTestsPassed: addCheck.passed,
      additiveTestsOutcome: addCheck.outcome,
      additiveTestsOutput: addCheck.output,
      durationMs: Date.now() - startMs,
      executedAt: new Date().toISOString(),
    };
  } finally {
    removeWorktree(params.mirrorDir, checkoutDir);
  }
}

/**
 * Executes a full differential replay against clean detached checkouts of `baseCommit` and
 * `headCommit` using the frozen independent evidence outside the editable worktree.
 */
export async function runDifferentialReplay(params: {
  readonly runId: string;
  readonly mirrorDir: string;
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly evidence: FrozenEvidenceBundle;
  readonly protectedTestsAudit: ProtectedTestAudit;
  readonly publicTestFiles: readonly string[];
  readonly processRegistry: ProcessTreeRegistry;
}): Promise<DifferentialReplayResult> {
  const replayId = `rpl_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
  const integrity = verifyFrozenEvidenceIntegrity(params.evidence);

  if (!integrity.valid || !params.protectedTestsAudit.passed) {
    const now = new Date().toISOString();
    const emptyCheck = (commit: string, role: 'base' | 'head'): ReplayCheckResult => ({
      commit,
      role,
      independentEvidencePassed: false,
      independentEvidenceExitCode: 99,
      independentEvidenceOutput: integrity.valid
        ? 'Protected test integrity check failed.'
        : `Evidence integrity failed: ${integrity.reason}`,
      publicTestsPassed: false,
      publicTestsOutcome: 'not_run',
      publicTestsNotRunReason: 'aborted by the fail-closed integrity check',
      publicTestsExitCode: 99,
      publicTestsSummary: 'Aborted due to fail-closed integrity check.',
      additiveTestsRun: [],
      additiveTestsPassed: false,
      additiveTestsOutcome: 'not_run',
      additiveTestsOutput: '',
      durationMs: 0,
      executedAt: now,
    });

    const evidenceKind = inferLegacyEvidenceKind({
      evidenceKind: params.evidence.evidenceKind,
      findingId: params.evidence.findingId,
      ruleId: params.evidence.minimization?.ruleId ?? null,
    });

    return {
      replayId,
      runId: params.runId,
      verifierVersion: VERIFIER_VERSION,
      evidenceKind,
      baseCommit: params.baseCommit,
      headCommit: params.headCommit,
      evidenceSha256: params.evidence.evidenceSha256,
      base: emptyCheck(params.baseCommit, 'base'),
      head: emptyCheck(params.headCommit, 'head'),
      differentialVerdict: 'integrity_failed',
      protectedTestsAudit: params.protectedTestsAudit,
      executedAt: now,
    };
  }

  const compilerRule = frozenCompilerFinding(params.evidence) !== undefined;
  const changedTypeScriptFiles = compilerRule ? execFileSync(resolveExecutable('git'), [
    '--git-dir', params.mirrorDir, 'diff', '--no-renames', '--name-only', '-z', params.baseCommit, params.headCommit, '--',
  ], { encoding: 'utf8', timeout: 10_000, windowsHide: true }).split('\0').filter((file) => /\.[cm]?tsx?$/i.test(file)) : undefined;
  const base = await verifySingleCommit({
    commit: params.baseCommit,
    role: 'base',
    mirrorDir: params.mirrorDir,
    repoRoot: params.repoRoot,
    stateDir: params.stateDir,
    evidence: params.evidence,
    publicTestFiles: params.publicTestFiles,
    additiveTestFiles: [],
    changedTypeScriptFiles,
    processRegistry: params.processRegistry,
  });

  const head = await verifySingleCommit({
    commit: params.headCommit,
    role: 'head',
    mirrorDir: params.mirrorDir,
    repoRoot: params.repoRoot,
    stateDir: params.stateDir,
    evidence: params.evidence,
    publicTestFiles: params.publicTestFiles,
    additiveTestFiles: params.protectedTestsAudit.additiveTestFiles,
    changedTypeScriptFiles,
    processRegistry: params.processRegistry,
  });

  let differentialVerdict: DifferentialReplayResult['differentialVerdict'];
  const expectedFindingId = params.evidence.findingId;
  const preliminaryKind = inferLegacyEvidenceKind({
    evidenceKind: params.evidence.evidenceKind,
    findingId: params.evidence.findingId,
    ruleId: params.evidence.minimization?.ruleId ?? null,
    replayOutput: base.independentEvidenceOutput,
  });

  let updatedRerunStats: RerunStatisticsEvidence | undefined = params.evidence.rerunStatistics;
  const typeScriptCheck = compilerRule ? compareCompilerObservations(base.compilerObservation, head.compilerObservation) : undefined;

  if (typeScriptCheck?.outcome === 'fail') {
    differentialVerdict = 'regressed';
  } else if (typeScriptCheck?.outcome === 'not_run' || compilerRule &&
    [base, head].some((side) => side.compilerObservation?.check.status === 'not_run')) {
    differentialVerdict = 'unfixed';
  } else if (preliminaryKind === 'rerun_statistics') {
    let headRuns = 0;
    let headFailures = -1;
    try {
      const parsed = JSON.parse(head.independentEvidenceOutput) as {
        findingId?: string;
        evidenceKind?: string;
        runs?: number;
        failures?: number;
      };
      if (
        parsed.findingId === expectedFindingId &&
        parsed.evidenceKind === 'rerun_statistics' &&
        typeof parsed.runs === 'number' &&
        typeof parsed.failures === 'number'
      ) {
        headRuns = parsed.runs;
        headFailures = parsed.failures;
      }
    } catch {
      headFailures = -1;
    }

    if (updatedRerunStats && headRuns > 0 && headFailures >= 0) {
      const candidateFlakeRate = Number((headFailures / headRuns).toFixed(4));
      const zeroFailureUpperBound95 =
        headFailures === 0 ? Number((1 - Math.pow(0.05, 1 / headRuns)).toFixed(4)) : null;
      const pValueUnderBaseRate =
        headFailures === 0 && updatedRerunStats.baseFlakeRate > 0
          ? Number(Math.pow(1 - updatedRerunStats.baseFlakeRate, headRuns).toFixed(6))
          : null;
      updatedRerunStats = {
        ...updatedRerunStats,
        candidateRuns: headRuns,
        candidateFailures: headFailures,
        candidateFlakeRate,
        zeroFailureUpperBound95,
        pValueUnderBaseRate,
        confidenceReduction:
          pValueUnderBaseRate === null ? null : Number((1 - pValueUnderBaseRate).toFixed(6)),
        diagnosisOnly: false,
      };
    }

    if (!updatedRerunStats || updatedRerunStats.baseFailures < 1) {
      differentialVerdict = 'not_reproduced_on_base';
    } else if (!head.independentEvidencePassed || headRuns < 1 || headFailures !== 0) {
      differentialVerdict = 'unfixed';
    } else if (rejects(publicOutcome(head), additiveOutcome(head))) {
      differentialVerdict = 'regressed';
    } else {
      differentialVerdict = 'fixed';
    }
  } else {
    if (
      publicOutcome(base) === 'fail' ||
      !reproducesFrozenFinding(expectedFindingId, base.independentEvidenceExitCode, base.independentEvidenceOutput)
    ) {
      differentialVerdict = 'not_reproduced_on_base';
    } else if (!head.independentEvidencePassed || !matchesEvidence(expectedFindingId, head.independentEvidenceOutput, false)) {
      differentialVerdict = 'unfixed';
    } else if (rejects(publicOutcome(head), additiveOutcome(head))) {
      differentialVerdict = 'regressed';
    } else {
      differentialVerdict = 'fixed';
    }
  }

  const evidenceKind =
    preliminaryKind === 'rerun_statistics'
      ? 'rerun_statistics'
      : inferLegacyEvidenceKind({
          evidenceKind: params.evidence.evidenceKind,
          findingId: params.evidence.findingId,
          ruleId: params.evidence.minimization?.ruleId ?? null,
          replayOutput: base.independentEvidenceOutput,
        });

  return {
    replayId,
    runId: params.runId,
    verifierVersion: VERIFIER_VERSION,
    evidenceKind,
    baseCommit: params.baseCommit,
    headCommit: params.headCommit,
    evidenceSha256: params.evidence.evidenceSha256,
    base,
    head,
    ...(typeScriptCheck ? { typeScriptCheck } : {}),
    differentialVerdict,
    protectedTestsAudit: params.protectedTestsAudit,
    ...(params.evidence.workLane ? { workLane: params.evidence.workLane } : {}),
    ...(params.evidence.additiveTestProvenance
      ? { additiveTestProvenance: params.evidence.additiveTestProvenance }
      : {}),
    ...(updatedRerunStats ? { rerunStatistics: updatedRerunStats } : {}),
    executedAt: new Date().toISOString(),
  };
}
