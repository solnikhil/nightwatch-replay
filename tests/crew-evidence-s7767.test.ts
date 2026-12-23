/**
 * Tests for Part B: S7767 evidence must derive its check from the flagged function and handle
 * .tsx components, non-exported functions, and standalone exported functions correctly.
 * A broken-evidence job (import error on base) must end with nothing spent.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { determineEvidenceKind, freezeIndependentEvidence } from '../src/evidence-freezer.js';
import type { AnalysisResult, StaticFinding } from '../src/types.js';
import { runCrewShift } from '../src/crew/tools/shift.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const tmpDirs: string[] = [];
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-s7767-'));
  tmpDirs.push(d);
  return d;
}

// A minimal StaticFinding for typescript:S7767
function s7767Finding(
  file: string,
  symbol: string,
  findingId = `sonar_typescript_s7767__${file.replaceAll('/', '_').replaceAll('.', '_')}__${symbol}__1`,
): StaticFinding {
  return {
    findingId,
    fingerprint: `typescript:S7767::${file}::${symbol}::1`,
    ruleId: 'typescript:S7767',
    file,
    symbol,
    line: 1,
    column: 0,
    title: `Use Math.trunc instead of ~~ in ${symbol}`,
    summary: 'Replace ~~ with Math.trunc',
    evidenceSnippet: 'const x = ~~val;',
    rootCause: '~~ overflows 32-bit integer',
    expectedContract: 'Replace ~~ with Math.trunc',
    source: 'sonarcloud',
  };
}

// A minimal repo root with the target file already written
function makeRepoRoot(relFile: string, source: string): string {
  const root = tempDir();
  const abs = path.join(root, relFile);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, source, 'utf8');
  return root;
}

function makeAnalysis(repoRoot: string, file: string, symbol: string, findingId?: string): AnalysisResult {
  return {
    repoRoot,
    baseCommit: 'aaaa'.repeat(10),
    source: 'sonarcloud',
    selectedFinding: s7767Finding(file, symbol, findingId),
    publicTestCoverage: [],
    timezoneAudit: { tzName: 'UTC', offsetMinutes: 0, isDst: false, auditedAt: '' },
  } as unknown as AnalysisResult;
}

// ---------------------------------------------------------------------------
// Part B Build 1: determineEvidenceKind for S7767
// ---------------------------------------------------------------------------

describe('S7767 evidence kind', () => {
  it('is static_recheck for a .tsx component', () => {
    const root = makeRepoRoot(
      'src/components/MetricCard.tsx',
      "export function MetricCard() { const v = ~~someVal; return null; }\n",
    );
    // .tsx file: not exported as a standalone function through dynamic import
    const analysis = makeAnalysis(root, 'src/components/MetricCard.tsx', 'MetricCard');
    expect(determineEvidenceKind(analysis)).toBe('static_recheck');
  });

  it('is static_recheck for a non-exported .ts function', () => {
    const root = makeRepoRoot(
      'src/lib/util.ts',
      "function truncVal(val: number) { return ~~val; }\nexport function noop() {}\n",
    );
    const analysis = makeAnalysis(root, 'src/lib/util.ts', 'truncVal');
    expect(determineEvidenceKind(analysis)).toBe('static_recheck');
  });

  it('is behavioral_replay for an exported standalone .ts function', () => {
    const root = makeRepoRoot(
      'src/lib/format.ts',
      "export function convertVal(val: number) { return ~~val; }\n",
    );
    const analysis = makeAnalysis(root, 'src/lib/format.ts', 'convertVal');
    expect(determineEvidenceKind(analysis)).toBe('behavioral_replay');
  });
});

// ---------------------------------------------------------------------------
// Part B Build 1: generated evidence scripts contain the right checks
// ---------------------------------------------------------------------------

describe('S7767 generated evidence script', () => {
  function freezeScript(repoRoot: string, file: string, symbol: string): string {
    const stateDir = tempDir();
    const worktreeRootDir = tempDir();
    const analysis = makeAnalysis(repoRoot, file, symbol);
    const bundle = freezeIndependentEvidence({ runId: 'r-test', stateDir, worktreeRootDir, analysis });
    return fs.readFileSync(bundle.reproTestPath, 'utf8');
  }

  it('.tsx component: script uses static_recheck and finds the function by name, not by line number', () => {
    const root = makeRepoRoot(
      'src/components/Breakdown.tsx',
      "export function Breakdown() { const v = ~~someVal; return null; }\n",
    );
    const script = freezeScript(root, 'src/components/Breakdown.tsx', 'Breakdown');
    expect(script).toContain("evidenceKind: 'static_recheck'");
    expect(script).toContain('Breakdown'); // function name used in check
    expect(script).not.toContain('parseTime'); // must NOT hardcode parseTime
    expect(script).not.toContain('await import('); // no dynamic import of .tsx
    // Located by function name (fnPattern variable), not by line number
    expect(script).toContain('fnPattern');
    expect(script).not.toMatch(/minLine|maxLine/); // no line-based lookup
  });

  it('non-exported .ts function: script uses static_recheck with function-name locator', () => {
    const root = makeRepoRoot(
      'src/lib/util.ts',
      "function truncVal(val: number) { return ~~val; }\nexport function noop() {}\n",
    );
    const script = freezeScript(root, 'src/lib/util.ts', 'truncVal');
    expect(script).toContain("evidenceKind: 'static_recheck'");
    expect(script).toContain('truncVal');
    expect(script).not.toContain('parseTime');
    expect(script).not.toContain('await import(');
    expect(script).toContain('fnPattern');
  });

  it('exported .ts function: script imports the module and checks the actual symbol', () => {
    const root = makeRepoRoot(
      'src/lib/format.ts',
      "export function convertVal(val: number) { return ~~val; }\n",
    );
    const script = freezeScript(root, 'src/lib/format.ts', 'convertVal');
    expect(script).toContain("evidenceKind: 'behavioral_replay'");
    expect(script).toContain('convertVal'); // actual symbol name
    expect(script).not.toContain('parseTime'); // must NOT hardcode parseTime
    expect(script).toContain('await import('); // imports the module
    expect(script).toContain('fnPattern'); // locates by name
    expect(script).not.toMatch(/minLine|maxLine/); // not by line number
  });
});

// ---------------------------------------------------------------------------
// Part B Build 3: broken evidence (import/environment error) → nothing spent
// ---------------------------------------------------------------------------

describe('broken evidence job', () => {
  it('ends with nothing spent when base evidence cannot run (environment error)', async () => {
    // Set up a minimal git repo
    const { execFileSync } = await import('node:child_process');
    const root = tempDir();
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = () => 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'a.test.ts'), "it('a', () => {});\n");
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 't@local.invalid'], { cwd: repo });
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: repo });

    const stateDir = path.join(root, 'state');

    const result = await runCrewShift(
      { repoRoot: repo, stateDir, duration: '1h', budgetUsd: 1, publishMode: 'local', lanes: ['sonar_public_test'] },
      {
        scoutLoader: async () => ({
          eligibleCandidates: [{ finding: {
            findingId: 'f-broken',
            fingerprint: 'fp-broken',
            ruleId: 'typescript:S7767',
            file: 'src/a.ts',
            symbol: 'a',
            title: 'fix a',
            rootCause: 'returns 1',
            source: 'sonarcloud',
          }}],
          laneACandidates: [],
        }),
        prepare: async ({ analysis, runId }: any) => ({
          analysis,
          diagnosisOnly: false,
          evidence: {
            bundleId: 'b-broken',
            runId,
            findingId: 'f-broken',
            repoRoot: analysis.repoRoot,
            baseCommit: analysis.baseCommit,
            evidenceDir: path.join(stateDir, 'evidence'),
            evidenceSha256: 'e'.repeat(64),
          },
        }),
        // Simulate an import/environment error in the evidence script
        baseEvidenceCheck: async () => ({
          passed: false,
          exitCode: 1,
          durationMs: 1,
          output: 'Error [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension ".tsx" for /path/Component.tsx',
        }),
        repair: () => { throw new Error('repair must not be called when evidence is broken'); },
        replay: () => { throw new Error('replay must not be called when evidence is broken'); },
      } as any,
    );

    const report = fs.readFileSync(result.reportPath, 'utf8');
    // Job must end with nothing spent
    expect(report).toContain('nothing spent');
    // No budget reservations should have been made
    expect(fs.existsSync(path.join(stateDir, 'budget.jsonl'))).toBe(false);
  });
});
