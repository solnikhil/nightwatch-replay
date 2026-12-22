/**
 * src/input-minimizer.ts
 * Execution-driven automatic input minimizer with path + oracle provenance.
 * Milestone 2+ — nightwatch-replay (v0.2.0: real S8786 super-linear growth oracle, no proxy loops).
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { buildIsolatedWorkerEnv, assertWorkerEnvFailClosed } from './isolation.js';
import { terminateProcessTree } from './win-process-tree.js';
import type {
  MinimizationProvenance,
  MinimizationStep,
  S8786DifferentialBenchmark,
  S8786GrowthResult,
  S8786ProbeMode,
  S8786SizeMeasurement,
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
 * Registers the child with the processRegistry and enforces a hard timeout watchdog.
 */
async function runTsxProbe(
  script: string,
  params: { repoRoot: string; processRegistry: ProcessTreeRegistry; timeoutMs: number },
): Promise<{ stdout: string; timedOut: boolean }> {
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
      windowsHide: true,
    });

    params.processRegistry.register(child);

    let timedOut = false;
    const watchdog = setTimeout(() => {
      timedOut = true;
      if (child.pid != null) {
        void terminateProcessTree(child.pid, { reason: 'input-minimizer-timeout' });
      }
    }, params.timeoutMs);

    return await new Promise<{ stdout: string; timedOut: boolean }>((resolve, reject) => {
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
        if (timedOut) {
          resolve({ stdout, timedOut: true });
        } else if (code === 0) {
          resolve({ stdout, timedOut: false });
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

export function makeNotApplicableMinimization(
  finding: StaticFinding,
  reason: string,
  durationMs = 0,
): MinimizationProvenance {
  return {
    status: 'not_applicable',
    notApplicableReason: reason,
    strategy: 'not_applicable',
    probeMode: null,
    s8786Growth: null,
    findingId: finding.findingId,
    ruleId: finding.ruleId,
    targetFile: finding.file,
    symbol: finding.symbol,
    seedInput: '',
    minimalInput: '',
    minimalBoundaryNeighbor: null,
    evaluationsCount: 0,
    steps: [],
    pathConfirmed: false,
    pathLinesHit: finding.sonarLines ?? [finding.line],
    oracleDescription: reason,
    baseObservedFailure: '',
    expectedOracleContract: finding.expectedContract,
    durationMs,
    minimizedAt: nowIso(),
  };
}

// ---------------------------------------------------------------------------
// Shared AST Regex Extraction & Adversarial Input Derivation (S8786)
// ---------------------------------------------------------------------------

export interface ExtractedRegexLiteral {
  readonly literal: string;
  readonly pattern: string;
  readonly flags: string;
  readonly line: number;
}

export function parseRegexLiteralParts(literal: string): { pattern: string; flags: string } | null {
  if (!literal.startsWith('/')) return null;
  const lastSlash = literal.lastIndexOf('/');
  if (lastSlash <= 0) return null;
  return {
    pattern: literal.slice(1, lastSlash),
    flags: literal.slice(lastSlash + 1),
  };
}

/**
 * Extracts regular expression literals from a TypeScript/JavaScript source file
 * at the specified 1-based line numbers using the TypeScript AST.
 */
export function extractRegexLiteralsAtLines(
  repoRoot: string,
  relFile: string,
  targetLines: readonly number[],
): ExtractedRegexLiteral[] {
  const absPath = path.join(repoRoot, relFile);
  if (!fs.existsSync(absPath)) return [];
  try {
    const source = fs.readFileSync(absPath, 'utf8');
    const sf = ts.createSourceFile(relFile, source, ts.ScriptTarget.Latest, true);
    const lineSet = new Set(targetLines);
    const seen = new Set<string>();
    const found: ExtractedRegexLiteral[] = [];

    const visit = (node: ts.Node): void => {
      if (ts.isRegularExpressionLiteral(node)) {
        const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        if (lineSet.has(startLine)) {
          const literal = node.getText(sf);
          const parts = parseRegexLiteralParts(literal);
          if (parts && !seen.has(literal)) {
            seen.add(literal);
            found.push({ literal, pattern: parts.pattern, flags: parts.flags, line: startLine });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return found;
  } catch {
    return [];
  }
}

export interface AdversarialTemplate {
  readonly label: string;
  readonly prefix: string;
  readonly repeatUnit: string;
  readonly suffix: string;
}

function pushUniqueTemplate(out: AdversarialTemplate[], item: AdversarialTemplate): void {
  if (!out.some((existing) => existing.label === item.label)) {
    out.push(item);
  }
}

/**
 * Derives candidate adversarial string templates systematically from a real regex pattern.
 * Uses plain string inspection (no super-linear regexes).
 */
export function deriveAdversarialTemplatesForRegex(pattern: string): AdversarialTemplate[] {
  const templates: AdversarialTemplate[] = [];

  if (pattern.includes('\\{') && pattern.includes('[^}]')) {
    pushUniqueTemplate(templates, {
      label: "'{'.repeat(n)",
      prefix: '',
      repeatUnit: '{',
      suffix: '',
    });
  }

  if (pattern.includes('\\/+') || pattern.includes('\\/*')) {
    pushUniqueTemplate(templates, {
      label: "'/'.repeat(n) + 'a'",
      prefix: '',
      repeatUnit: '/',
      suffix: 'a',
    });
    pushUniqueTemplate(templates, {
      label: "'a' + '/'.repeat(n) + 'a'",
      prefix: 'a',
      repeatUnit: '/',
      suffix: 'a',
    });
  }

  if (pattern.includes('\\d+') || pattern.includes('\\d*')) {
    pushUniqueTemplate(templates, {
      label: "'0'.repeat(n) + 'a'",
      prefix: '',
      repeatUnit: '0',
      suffix: 'a',
    });
    pushUniqueTemplate(templates, {
      label: "'a' + '0'.repeat(n) + 'a'",
      prefix: 'a',
      repeatUnit: '0',
      suffix: 'a',
    });
  }

  if (pattern.includes('\\W*') || pattern.includes('\\W+')) {
    pushUniqueTemplate(templates, {
      label: "' '.repeat(n) + 'a'",
      prefix: '',
      repeatUnit: ' ',
      suffix: 'a',
    });
  }

  if (pattern.includes('\\s+') || pattern.includes('\\s*')) {
    pushUniqueTemplate(templates, {
      label: "' '.repeat(n) + 'a'",
      prefix: '',
      repeatUnit: ' ',
      suffix: 'a',
    });
  }

  if (
    pattern.includes('\\w+') ||
    pattern.includes('\\w*') ||
    pattern.includes('a+') ||
    pattern.includes('a*') ||
    pattern.includes('.+') ||
    pattern.includes('.*') ||
    pattern.includes('[a-z]')
  ) {
    pushUniqueTemplate(templates, {
      label: "'a'.repeat(n) + '!'",
      prefix: '',
      repeatUnit: 'a',
      suffix: '!',
    });
  }

  return templates;
}

// ---------------------------------------------------------------------------
// Robust Super-Linearity Growth Evaluator (repeated runs + doubling ratios)
// ---------------------------------------------------------------------------

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Evaluates whether measured medians across input sizes demonstrate clear super-linear growth.
 * Requires repeated-run medians, consistent high consecutive growth ratios, and an overall
 * scaling factor well above linear (not a single arbitrary 10ms threshold).
 */
export function evaluateGrowthCurve(params: {
  readonly measurements: readonly S8786SizeMeasurement[];
  readonly ladderKind: 'exponential' | 'polynomial';
  readonly timedOut: boolean;
}): {
  readonly growthRatios: number[];
  readonly medianGrowthRatio: number;
  readonly superLinear: boolean;
  readonly reason: string;
} {
  const { measurements, ladderKind, timedOut } = params;
  const growthRatios: number[] = [];

  for (let i = 1; i < measurements.length; i++) {
    const prev = measurements[i - 1]!.medianMs;
    const curr = measurements[i]!.medianMs;
    const ratio = curr / Math.max(prev, 0.005);
    growthRatios.push(Number(ratio.toFixed(2)));
  }

  const tailRatios = growthRatios.length >= 2 ? growthRatios.slice(-2) : growthRatios;
  const medianGrowthRatio = Number(computeMedian(tailRatios).toFixed(2));

  if (timedOut) {
    return {
      growthRatios,
      medianGrowthRatio,
      superLinear: true,
      reason: `Execution hit hard timeout on ${ladderKind} adversarial ladder (observed median growth ratio ${medianGrowthRatio}x).`,
    };
  }

  if (measurements.length < 3) {
    return {
      growthRatios,
      medianGrowthRatio,
      superLinear: false,
      reason: `Insufficient size points measured (${measurements.length}) to prove super-linear scaling.`,
    };
  }

  const first = measurements[0]!;
  const last = measurements[measurements.length - 1]!;

  if (ladderKind === 'exponential') {
    const stepRatiosOk = tailRatios.length >= 2 && tailRatios.every((r) => r >= 2.5);
    const superLinear = last.medianMs >= 5.0 && stepRatiosOk && medianGrowthRatio >= 3.0;
    return {
      growthRatios,
      medianGrowthRatio,
      superLinear,
      reason: superLinear
        ? `Exponential growth confirmed: median time grew from ${first.medianMs.toFixed(2)}ms (n=${first.inputLength}) to ${last.medianMs.toFixed(2)}ms (n=${last.inputLength}), tail step ratios [${tailRatios.join('x, ')}x] (median ${medianGrowthRatio}x per +4 chars).`
        : `No exponential growth on small ladder (n=${last.inputLength} median=${last.medianMs.toFixed(3)}ms, tail ratios [${tailRatios.join('x, ')}x]).`,
    };
  }

  const sizeFactor = last.inputLength / Math.max(first.inputLength, 1);
  const timeFactor = last.medianMs / Math.max(first.medianMs, 0.005);
  const tailDoublingOk = tailRatios.length >= 2 && tailRatios.every((r) => r >= 2.8);
  const overallSuperLinear = timeFactor >= sizeFactor * 2.5;
  const superLinear =
    last.medianMs >= 5.0 && tailDoublingOk && medianGrowthRatio >= 3.0 && overallSuperLinear;

  return {
    growthRatios,
    medianGrowthRatio,
    superLinear,
    reason: superLinear
      ? `Quadratic/super-linear growth confirmed: median time grew from ${first.medianMs.toFixed(2)}ms (n=${first.inputLength}) to ${last.medianMs.toFixed(2)}ms (n=${last.inputLength}) (${timeFactor.toFixed(1)}x for ${sizeFactor}x size); consecutive doubling ratios [${tailRatios.join('x, ')}x] (median ${medianGrowthRatio}x vs 2.0x linear).`
      : `Linear or sub-threshold runtime: n=${first.inputLength} (${first.medianMs.toFixed(3)}ms) -> n=${last.inputLength} (${last.medianMs.toFixed(3)}ms), doubling ratios [${tailRatios.join('x, ')}x] (median ${medianGrowthRatio}x).`,
  };
}

// ---------------------------------------------------------------------------
// S8786 Target-Function Invocation Resolver
// ---------------------------------------------------------------------------

export interface S8786TargetInvocation {
  readonly targetLabel: string;
  readonly invokeCode: string;
}

function hasExportModifier(node: ts.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function isStringTypedParam(param: ts.ParameterDeclaration): boolean {
  if (!param.type) return true;
  return param.type.kind === ts.SyntaxKind.StringKeyword;
}

function isPrimitiveNonObjectType(typeNode: ts.TypeNode | undefined): boolean {
  if (!typeNode) return false;
  return (
    typeNode.kind === ts.SyntaxKind.StringKeyword ||
    typeNode.kind === ts.SyntaxKind.NumberKeyword ||
    typeNode.kind === ts.SyntaxKind.BooleanKeyword
  );
}

interface ExportedStringFnSignature {
  readonly callArgsCode: string;
}

function inspectSignatureForStringInvocation(
  parameters: ts.NodeArray<ts.ParameterDeclaration>,
): ExportedStringFnSignature | null {
  if (parameters.length < 1 || parameters.length > 2) return null;
  if (!isStringTypedParam(parameters[0]!)) return null;
  if (parameters.length === 1) {
    return { callArgsCode: 's' };
  }
  const second = parameters[1]!;
  if (second.questionToken || second.initializer) {
    return { callArgsCode: 's' };
  }
  if (!isPrimitiveNonObjectType(second.type)) {
    return { callArgsCode: 's, {}' };
  }
  return null;
}

function findExportedStringFunctionInAst(
  sourceFile: ts.SourceFile,
  symbolName: string,
): ExportedStringFnSignature | null {
  let matched: ExportedStringFnSignature | null = null;
  const visit = (node: ts.Node): void => {
    if (matched) return;
    if (
      ts.isFunctionDeclaration(node) &&
      hasExportModifier(node) &&
      node.name?.text === symbolName
    ) {
      matched = inspectSignatureForStringInvocation(node.parameters);
      if (matched) return;
    }
    if (ts.isVariableStatement(node) && hasExportModifier(node)) {
      for (const decl of node.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.name.text === symbolName &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          matched = inspectSignatureForStringInvocation(decl.initializer.parameters);
          if (matched) return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return matched;
}

/**
 * Pure AST-based invocation resolver for exported functions accepting a string as parameter 0.
 * Contains zero per-finding lookup tables or file/symbol hard-codes.
 */
export function resolveS8786TargetInvocation(
  repoRoot: string,
  finding: StaticFinding,
): S8786TargetInvocation | null {
  if (!finding.symbol || finding.symbol === '<module>') {
    return null;
  }

  const normFile = finding.file.replaceAll('\\', '/');
  const absPath = path.join(repoRoot, finding.file);
  if (!fs.existsSync(absPath)) return null;
  try {
    const src = fs.readFileSync(absPath, 'utf8');
    const sf = ts.createSourceFile(finding.file, src, ts.ScriptTarget.Latest, true);
    const sig = findExportedStringFunctionInAst(sf, finding.symbol);
    if (sig) {
      return {
        targetLabel: `${normFile}#${finding.symbol}`,
        invokeCode: `(mod, s) => mod[${JSON.stringify(finding.symbol)}](${sig.callArgsCode})`,
      };
    }
  } catch {
    return null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// S8786 Isolated Subprocess Timing Probe
// ---------------------------------------------------------------------------

interface RawProbeOutput {
  readonly measurements: S8786SizeMeasurement[];
  readonly softCapped: boolean;
}

async function runS8786TimingLadder(params: {
  readonly repoRoot: string;
  readonly finding: StaticFinding;
  readonly mode: S8786ProbeMode;
  readonly invocation: S8786TargetInvocation | null;
  readonly regex: ExtractedRegexLiteral;
  readonly template: AdversarialTemplate;
  readonly ladderKind: 'exponential' | 'polynomial';
  readonly sizes: readonly number[];
  readonly repeats?: number;
  readonly softCapMs?: number;
  readonly timeoutMs: number;
  readonly processRegistry: ProcessTreeRegistry;
}): Promise<S8786GrowthResult> {
  const repeats = params.repeats ?? 5;
  const softCapMs = params.softCapMs ?? 750;
  const targetLabel =
    params.mode === 'target_function' && params.invocation
      ? params.invocation.targetLabel
      : `extracted regex ${params.regex.literal} from ${params.finding.file}:${params.regex.line}`;

  const setupRunnerCode =
    params.mode === 'target_function' && params.invocation
      ? `
const targetUrl = pathToFileURL(path.join(repoRoot, ${JSON.stringify(params.finding.file)})).href;
const mod = await import(targetUrl);
const invoke = ${params.invocation.invokeCode};
const execOnce = (input: string): boolean => {
  try {
    invoke(mod, input);
    return false;
  } catch {
    return true;
  }
};
`
      : `
const re = new RegExp(${JSON.stringify(params.regex.pattern)}, ${JSON.stringify(params.regex.flags)});
const execOnce = (input: string): boolean => {
  re.lastIndex = 0;
  input.replace(re, '');
  return false;
};
`;

  const script = `
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const repoRoot = process.env.NIGHTWATCH_TARGET_WORKTREE as string;
${setupRunnerCode}

const prefix = ${JSON.stringify(params.template.prefix)};
const unit = ${JSON.stringify(params.template.repeatUnit)};
const suffix = ${JSON.stringify(params.template.suffix)};
const sizes: number[] = ${JSON.stringify(params.sizes)};
const repeats = ${repeats};
const softCapMs = ${softCapMs};

const makeInput = (n: number): string => prefix + unit.repeat(n) + suffix;

// Warmup runs (not recorded) so V8 compiles the regex/function before measuring n_0
const warmupSize = Math.max(4, Math.floor(sizes[0] / 2));
for (let w = 0; w < 3; w++) {
  execOnce(makeInput(warmupSize));
}

const measurements: Array<{ inputLength: number; medianMs: number; runsMs: number[]; threw: boolean }> = [];
let softCapped = false;

for (const n of sizes) {
  const s = makeInput(n);
  const runsMs: number[] = [];
  let threw = false;
  for (let r = 0; r < repeats; r++) {
    const t0 = performance.now();
    const didThrow = execOnce(s);
    const dt = performance.now() - t0;
    if (didThrow) threw = true;
    runsMs.push(Number(dt.toFixed(4)));
    if (dt >= softCapMs) {
      softCapped = true;
      break;
    }
  }
  const sorted = [...runsMs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianMs = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  measurements.push({
    inputLength: n,
    medianMs: Number(medianMs.toFixed(4)),
    runsMs,
    threw,
  });
  if (softCapped) break;
}

process.stdout.write(JSON.stringify({ measurements, softCapped }));
`;

  const { stdout, timedOut } = await runTsxProbe(script, {
    repoRoot: params.repoRoot,
    processRegistry: params.processRegistry,
    timeoutMs: params.timeoutMs,
  });

  let parsed: RawProbeOutput = { measurements: [], softCapped: false };
  if (stdout.trim()) {
    try {
      parsed = JSON.parse(stdout.trim()) as RawProbeOutput;
    } catch {
      parsed = { measurements: [], softCapped: false };
    }
  }

  const evalRes = evaluateGrowthCurve({
    measurements: parsed.measurements,
    ladderKind: params.ladderKind,
    timedOut,
  });

  return {
    probeMode: params.mode,
    targetLabel,
    regexLiteral: params.regex.literal,
    inputTemplate: params.template.label,
    ladderKind: params.ladderKind,
    measurements: parsed.measurements,
    growthRatios: evalRes.growthRatios,
    medianGrowthRatio: evalRes.medianGrowthRatio,
    superLinear: evalRes.superLinear,
    timedOut,
    reason: evalRes.reason,
  };
}

const EXP_LADDER = [12, 16, 20, 24] as const;
const POLY_LADDER = [1000, 2000, 4000, 8000] as const;
const POLY_EXTENDED_LADDER = [2000, 4000, 8000, 16000] as const;

async function findSuperLinearGrowthForMode(params: {
  readonly repoRoot: string;
  readonly finding: StaticFinding;
  readonly mode: S8786ProbeMode;
  readonly invocation: S8786TargetInvocation | null;
  readonly regexes: readonly ExtractedRegexLiteral[];
  readonly timeoutMs: number;
  readonly processRegistry: ProcessTreeRegistry;
}): Promise<{ best: S8786GrowthResult | null; error: string | null }> {
  let lastResult: S8786GrowthResult | null = null;
  const probeTimeout = Math.min(params.timeoutMs, 15_000);

  for (const regex of params.regexes) {
    const templates = deriveAdversarialTemplatesForRegex(regex.pattern);
    for (const template of templates) {
      try {
        // Step 1: tiny exponential ladder first so exponential regexes like (a+)+ never hang
        const expRes = await runS8786TimingLadder({
          repoRoot: params.repoRoot,
          finding: params.finding,
          mode: params.mode,
          invocation: params.invocation,
          regex,
          template,
          ladderKind: 'exponential',
          sizes: EXP_LADDER,
          repeats: 5,
          softCapMs: 500,
          timeoutMs: probeTimeout,
          processRegistry: params.processRegistry,
        });
        lastResult = expRes;
        if (expRes.superLinear) {
          return { best: expRes, error: null };
        }

        // Step 2: polynomial doubling ladder [1000, 2000, 4000, 8000]
        const polyRes = await runS8786TimingLadder({
          repoRoot: params.repoRoot,
          finding: params.finding,
          mode: params.mode,
          invocation: params.invocation,
          regex,
          template,
          ladderKind: 'polynomial',
          sizes: POLY_LADDER,
          repeats: 5,
          softCapMs: 750,
          timeoutMs: probeTimeout,
          processRegistry: params.processRegistry,
        });
        lastResult = polyRes;
        if (polyRes.superLinear) {
          return { best: polyRes, error: null };
        }

        // Step 3: if n=8000 was fast but showed elevated doubling ratio, test extended ladder [2000..16000]
        const lastMedian = polyRes.measurements[polyRes.measurements.length - 1]?.medianMs ?? 0;
        if (lastMedian >= 1.0 && lastMedian < 5.0 && polyRes.medianGrowthRatio >= 2.6) {
          const extRes = await runS8786TimingLadder({
            repoRoot: params.repoRoot,
            finding: params.finding,
            mode: params.mode,
            invocation: params.invocation,
            regex,
            template,
            ladderKind: 'polynomial',
            sizes: POLY_EXTENDED_LADDER,
            repeats: 5,
            softCapMs: 1000,
            timeoutMs: probeTimeout,
            processRegistry: params.processRegistry,
          });
          lastResult = extRes;
          if (extRes.superLinear) {
            return { best: extRes, error: null };
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { best: lastResult, error: msg };
      }
    }
  }

  return { best: lastResult, error: null };
}

/**
 * Benchmarks an S8786 finding on BOTH real base and candidate checkouts.
 * Counts as reproduced ONLY if base shows clear super-linear growth and candidate does not.
 * Never fabricates an input or timing.
 */
export async function benchmarkS8786Differential(params: {
  readonly baseWorktreeDir: string;
  readonly candidateWorktreeDir: string;
  readonly finding: StaticFinding;
  readonly processRegistry: ProcessTreeRegistry;
  readonly timeoutMs?: number;
}): Promise<S8786DifferentialBenchmark | null> {
  const timeoutMs = params.timeoutMs ?? 20_000;
  const targetLines = params.finding.sonarLines?.length
    ? params.finding.sonarLines
    : [params.finding.line];
  const baseRegexes = extractRegexLiteralsAtLines(
    params.baseWorktreeDir,
    params.finding.file,
    targetLines,
  );
  if (baseRegexes.length === 0) {
    return null;
  }

  const invocation = resolveS8786TargetInvocation(params.baseWorktreeDir, params.finding);
  let baseGrowth: S8786GrowthResult | null = null;
  let targetErr: string | null = null;

  if (invocation) {
    const targetAttempt = await findSuperLinearGrowthForMode({
      repoRoot: params.baseWorktreeDir,
      finding: params.finding,
      mode: 'target_function',
      invocation,
      regexes: baseRegexes,
      timeoutMs,
      processRegistry: params.processRegistry,
    });
    targetErr = targetAttempt.error;
    if (targetAttempt.best?.superLinear) {
      baseGrowth = targetAttempt.best;
    }
  }

  if (!baseGrowth) {
    const regexAttempt = await findSuperLinearGrowthForMode({
      repoRoot: params.baseWorktreeDir,
      finding: params.finding,
      mode: 'extracted_regex',
      invocation: null,
      regexes: baseRegexes,
      timeoutMs,
      processRegistry: params.processRegistry,
    });
    baseGrowth = regexAttempt.best;
  }

  if (!baseGrowth) {
    return null;
  }

  const matchedRegex =
    baseRegexes.find((r) => r.literal === baseGrowth!.regexLiteral) ?? baseRegexes[0]!;
  const matchedTemplate =
    deriveAdversarialTemplatesForRegex(matchedRegex.pattern).find(
      (t) => t.label === baseGrowth!.inputTemplate,
    ) ?? deriveAdversarialTemplatesForRegex(matchedRegex.pattern)[0]!;
  const candidateSourcePath = path.join(params.candidateWorktreeDir, params.finding.file);
  const candidateSource = fs.existsSync(candidateSourcePath)
    ? fs.readFileSync(candidateSourcePath, 'utf8')
    : '';
  const baseSourcePath = path.join(params.baseWorktreeDir, params.finding.file);
  const baseSource = fs.existsSync(baseSourcePath)
    ? fs.readFileSync(baseSourcePath, 'utf8')
    : '';

  const countOcc = (text: string, needle: string): number => {
    let count = 0;
    let pos = 0;
    while (needle.length > 0) {
      const idx = text.indexOf(needle, pos);
      if (idx === -1) break;
      count += 1;
      pos = idx + needle.length;
    }
    return count;
  };
  const candidateRegexRemoved =
    countOcc(candidateSource, matchedRegex.literal) < countOcc(baseSource, matchedRegex.literal);

  const sizes = baseGrowth.measurements.map((m) => m.inputLength);

  if (baseGrowth.probeMode === 'target_function' && invocation) {
    const candGrowth = await runS8786TimingLadder({
      repoRoot: params.candidateWorktreeDir,
      finding: params.finding,
      mode: 'target_function',
      invocation,
      regex: matchedRegex,
      template: matchedTemplate,
      ladderKind: baseGrowth.ladderKind,
      sizes: sizes.length >= 3 ? sizes : POLY_LADDER,
      repeats: 5,
      softCapMs: 750,
      timeoutMs: Math.min(timeoutMs, 15_000),
      processRegistry: params.processRegistry,
    });

    const baseLastMs = baseGrowth.measurements[baseGrowth.measurements.length - 1]?.medianMs ?? 0;
    const candLastMs = candGrowth.measurements[candGrowth.measurements.length - 1]?.medianMs ?? 0;
    const candidateFast =
      !candGrowth.superLinear &&
      !candGrowth.timedOut &&
      (candLastMs < 2.0 || candLastMs < baseLastMs * 0.25);
    const reproduced = baseGrowth.superLinear && candidateFast;

    return {
      reproduced,
      evidenceKind: reproduced ? 'behavioral_replay' : 'static_recheck',
      probeMode: 'target_function',
      targetLabel: baseGrowth.targetLabel,
      regexLiteral: matchedRegex.literal,
      inputTemplate: baseGrowth.inputTemplate,
      base: baseGrowth,
      candidate: candGrowth,
      candidateRegexRemoved,
      summary: reproduced
        ? `Target function ${baseGrowth.targetLabel} showed super-linear growth on base (${baseLastMs.toFixed(2)}ms at n=${sizes[sizes.length - 1]}, median doubling ratio ${baseGrowth.medianGrowthRatio}x) and linear runtime on candidate (${candLastMs.toFixed(3)}ms at n=${sizes[sizes.length - 1]}).`
        : `Differential target-function benchmark did not confirm super-linear -> linear transition (base superLinear=${baseGrowth.superLinear}, candidate superLinear=${candGrowth.superLinear}).`,
    };
  }

  // Extracted-regex mode: target function could not be executed directly outside framework/DB/Date boundary
  const baseLastMs = baseGrowth.measurements[baseGrowth.measurements.length - 1]?.medianMs ?? 0;
  const baseLastN = sizes[sizes.length - 1] ?? 0;
  const noteSuffix = targetErr
    ? ` (target module could not be executed standalone: ${targetErr.slice(0, 120)})`
    : ' (enclosing function is framework/Date/hook-coupled and cannot accept arbitrary strings directly)';

  return {
    reproduced: false,
    evidenceKind: 'static_recheck',
    probeMode: 'extracted_regex',
    targetLabel: baseGrowth.targetLabel,
    regexLiteral: matchedRegex.literal,
    inputTemplate: baseGrowth.inputTemplate,
    base: baseGrowth,
    candidate: null,
    candidateRegexRemoved,
    summary: baseGrowth.superLinear
      ? `Extracted base regex ${matchedRegex.literal} showed super-linear growth (${baseLastMs.toFixed(2)}ms at n=${baseLastN}, median doubling ratio ${baseGrowth.medianGrowthRatio}x); candidate removed regex literal (removed=${candidateRegexRemoved})${noteSuffix}. Classified as static_recheck because candidate code was not behaviorally executed on adversarial inputs.`
      : `Extracted base regex ${matchedRegex.literal} did not show super-linear growth on tested inputs${noteSuffix}.`,
  };
}

/**
 * Runs the same real-function S8786 growth ladders as `benchmarkS8786Differential`, but on ONE tree.
 * The adversarial inputs come from the regex literals at the finding's lines in `regexSourceDir` (the
 * commit the finding was recorded on); the function that is timed is the one in `treeDir`. This lets
 * a later commit be judged without trusting that its line numbers still match.
 */
export async function probeS8786TargetFunction(params: {
  readonly regexSourceDir: string;
  readonly treeDir: string;
  readonly finding: StaticFinding;
  readonly processRegistry: ProcessTreeRegistry;
  readonly timeoutMs?: number;
}): Promise<
  | { readonly status: 'not_runnable'; readonly reason: string }
  | { readonly status: 'measured'; readonly growth: S8786GrowthResult }
> {
  const lines = params.finding.sonarLines?.length ? params.finding.sonarLines : [params.finding.line];
  const regexes = extractRegexLiteralsAtLines(params.regexSourceDir, params.finding.file, lines);
  if (regexes.length === 0) return { status: 'not_runnable', reason: 'no regex literal at the finding lines' };
  const invocation = resolveS8786TargetInvocation(params.treeDir, params.finding);
  if (!invocation) {
    return { status: 'not_runnable', reason: 'the flagged function is not an exported string function in this tree' };
  }
  const attempt = await findSuperLinearGrowthForMode({
    repoRoot: params.treeDir,
    finding: params.finding,
    mode: 'target_function',
    invocation,
    regexes,
    timeoutMs: params.timeoutMs ?? 20_000,
    processRegistry: params.processRegistry,
  });
  if (attempt.error) return { status: 'not_runnable', reason: `function could not run standalone: ${attempt.error.slice(0, 160)}` };
  const best = attempt.best;
  if (!best || (!best.superLinear && (best.timedOut || best.measurements.length < 3))) {
    return { status: 'not_runnable', reason: 'the function produced no usable timing ladder' };
  }
  if (best.measurements.length > 0 && best.measurements.every((m) => m.threw === true && m.medianMs < 0.05)) {
    return { status: 'not_runnable', reason: 'the function threw on every probe input' };
  }
  return { status: 'measured', growth: best };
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

  const { stdout } = await runTsxProbe(script, params);
  const { lo, hi, rHi, steps } = JSON.parse(stdout) as {
    lo: number;
    hi: number;
    rHi: { passed: boolean; days: number; hours: number; minutes: number; seconds: number; ms: number; val: number };
    steps: MinimizationStep[];
  };

  return {
    status: 'minimized',
    notApplicableReason: null,
    strategy: 'binary_search_numeric_boundary',
    probeMode: null,
    s8786Growth: null,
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

  const { stdout } = await runTsxProbe(script, params);
  const { lo, hi, rHi, steps } = JSON.parse(stdout) as {
    lo: number;
    hi: number;
    rHi: { passed: boolean; spanMs: number };
    steps: MinimizationStep[];
  };

  return {
    status: 'minimized',
    notApplicableReason: null,
    strategy: 'binary_search_span_ms',
    probeMode: null,
    s8786Growth: null,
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
// Case C: typescript:S2871 — ddmin_array against real exported target function
// ---------------------------------------------------------------------------

async function minimizeS2871(
  params: { repoRoot: string; finding: StaticFinding; processRegistry: ProcessTreeRegistry; timeoutMs: number },
): Promise<MinimizationProvenance> {
  const { finding } = params;
  const startMs = Date.now();

  const script = `
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const repoRoot = process.env.NIGHTWATCH_TARGET_WORKTREE as string;
const targetUrl = pathToFileURL(path.join(repoRoot, ${JSON.stringify(finding.file)})).href;
const mod = await import(targetUrl);
const targetFn = mod[${JSON.stringify(finding.symbol)}];
if (typeof targetFn !== 'function') {
  throw new Error('Target symbol is not an exported function');
}

type Step = { step: number; candidateInput: string; failedOracle: boolean; pathHit: boolean; summary: string };
const steps: Step[] = [];

const localeCmp = (a: string, b: string): number => a.localeCompare(b);

const oracle = (arr: string[]): boolean => {
  if (arr.length < 2) return false;
  const actual = targetFn([...arr]);
  if (!Array.isArray(actual)) return false;
  const localeSort = [...arr].sort(localeCmp);
  return JSON.stringify(actual) !== JSON.stringify(localeSort);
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
  actual: targetFn([...current]),
  locale: [...current].sort(localeCmp),
}));
`;

  try {
    const { stdout, timedOut } = await runTsxProbe(script, params);
    if (timedOut || !stdout.trim()) {
      return makeNotApplicableMinimization(
        finding,
        `Target function ${finding.file}#${finding.symbol} timed out during S2871 ddmin probe.`,
        Date.now() - startMs,
      );
    }
    const { current, finalFails, steps, actual, locale } = JSON.parse(stdout) as {
      current: string[];
      finalFails: boolean;
      steps: MinimizationStep[];
      actual: string[];
      locale: string[];
    };

    if (!finalFails) {
      return makeNotApplicableMinimization(
        finding,
        `Target function ${finding.file}#${finding.symbol} did not diverge from localeCompare order on seed input.`,
        Date.now() - startMs,
      );
    }

    const seed = ['zebra', 'Zebra', 'beta', 'apple'];
    return {
      status: 'minimized',
      notApplicableReason: null,
      strategy: 'ddmin_array',
      probeMode: null,
      s8786Growth: null,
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
      oracleDescription: `${finding.file}#${finding.symbol} output differs from explicit localeCompare sort order`,
      baseObservedFailure: JSON.stringify({ actual, locale }),
      expectedOracleContract:
        'Array.sort without comparator uses UTF-16 code-unit order; explicit comparator defines deterministic order',
      durationMs: Date.now() - startMs,
      minimizedAt: nowIso(),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return makeNotApplicableMinimization(
      finding,
      `Could not execute ${finding.file}#${finding.symbol} standalone for S2871 minimization: ${msg.slice(0, 160)}`,
      Date.now() - startMs,
    );
  }
}

// ---------------------------------------------------------------------------
// Case D: typescript:S8786 — Real super-linear growth probe (NO proxy loop)
// ---------------------------------------------------------------------------

async function minimizeS8786Real(
  params: { repoRoot: string; finding: StaticFinding; processRegistry: ProcessTreeRegistry; timeoutMs: number },
): Promise<MinimizationProvenance> {
  const { repoRoot, finding } = params;
  const startMs = Date.now();

  const targetLines = finding.sonarLines?.length ? finding.sonarLines : [finding.line];
  const regexes = extractRegexLiteralsAtLines(repoRoot, finding.file, targetLines);
  if (regexes.length === 0) {
    return makeNotApplicableMinimization(
      finding,
      `No regular expression literal found at ${finding.file}:${targetLines.join(',')} for S8786 behavioral timing probe.`,
      Date.now() - startMs,
    );
  }

  const invocation = resolveS8786TargetInvocation(repoRoot, finding);
  let growth: S8786GrowthResult | null = null;
  let targetErr: string | null = null;

  if (invocation) {
    const targetAttempt = await findSuperLinearGrowthForMode({
      repoRoot,
      finding,
      mode: 'target_function',
      invocation,
      regexes,
      timeoutMs: params.timeoutMs,
      processRegistry: params.processRegistry,
    });
    targetErr = targetAttempt.error;
    if (targetAttempt.best?.superLinear) {
      growth = targetAttempt.best;
    }
  }

  if (!growth) {
    const regexAttempt = await findSuperLinearGrowthForMode({
      repoRoot,
      finding,
      mode: 'extracted_regex',
      invocation: null,
      regexes,
      timeoutMs: params.timeoutMs,
      processRegistry: params.processRegistry,
    });
    if (regexAttempt.best?.superLinear) {
      growth = regexAttempt.best;
    }
  }

  if (!growth || !growth.superLinear) {
    const suffix = targetErr ? ` (target_function error: ${targetErr.slice(0, 120)})` : '';
    return makeNotApplicableMinimization(
      finding,
      `Super-linear growth was not reproduced against real code/regex (${regexes.map((r) => r.literal).join(', ')}) within safe timing ladder${suffix}.`,
      Date.now() - startMs,
    );
  }

  const steps: MinimizationStep[] = growth.measurements.map((m, idx) => ({
    step: idx + 1,
    candidateInput: `${growth!.inputTemplate} (n=${m.inputLength})`,
    failedOracle: idx === growth!.measurements.length - 1 ? growth!.superLinear : false,
    pathHit: growth!.probeMode === 'target_function',
    summary: `n=${m.inputLength}: median=${m.medianMs.toFixed(3)}ms (runs=[${m.runsMs.map((v) => v.toFixed(2)).join(', ')}]${m.threw ? ', threw' : ''})`,
  }));

  const first = growth.measurements[0];
  const last = growth.measurements[growth.measurements.length - 1];
  const seedDesc = first
    ? `${growth.inputTemplate} [n=${first.inputLength}..${last?.inputLength ?? first.inputLength}]`
    : growth.inputTemplate;
  const minDesc = last
    ? `${growth.inputTemplate} at n=${last.inputLength} (median ${last.medianMs.toFixed(2)}ms, ${growth.medianGrowthRatio}x/${growth.ladderKind === 'exponential' ? '+4' : '2x'})`
    : growth.inputTemplate;

  return {
    status: 'minimized',
    notApplicableReason: null,
    strategy: 's8786_superlinear_growth',
    probeMode: growth.probeMode,
    s8786Growth: growth,
    findingId: finding.findingId,
    ruleId: finding.ruleId,
    targetFile: finding.file,
    symbol: finding.symbol,
    seedInput: seedDesc,
    minimalInput: minDesc,
    minimalBoundaryNeighbor: first ? `n=${first.inputLength} (median ${first.medianMs.toFixed(2)}ms)` : null,
    evaluationsCount: growth.measurements.reduce((acc, m) => acc + m.runsMs.length, 0),
    steps,
    pathConfirmed: growth.probeMode === 'target_function' && growth.superLinear,
    pathLinesHit: finding.sonarLines ?? [finding.line],
    oracleDescription: `Real ${growth.probeMode} timing growth probe on ${growth.targetLabel} (regex ${growth.regexLiteral}): 5 repeated runs per size across ${growth.ladderKind} ladder; super-linear if consecutive growth ratios >= 2.8x (median >= 3.0x) and overall scaling >= 2.5x linear.`,
    baseObservedFailure: growth.reason,
    expectedOracleContract:
      'Target must run in linear O(N) time without super-linear backtracking growth.',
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
      return minimizeS8786Real({ ...params, timeoutMs });
    case 'typescript:S7773':
      return makeNotApplicableMinimization(
        params.finding,
        'typescript:S7773 (Number.parseInt / Number.parseFloat) has identical runtime semantics to global parseInt/parseFloat (Number.parseInt === parseInt, Number.parseFloat === parseFloat); behavioral input minimization is not applicable.',
      );
    case 'typescript:S6638':
      return makeNotApplicableMinimization(
        params.finding,
        'typescript:S6638 is a static control-flow/truthiness rule; automated behavioral input minimization is not applicable.',
      );
    default:
      return makeNotApplicableMinimization(
        params.finding,
        `Rule ${params.finding.ruleId} does not have a verified behavioral input minimizer; input minimization is not applicable.`,
      );
  }
}
