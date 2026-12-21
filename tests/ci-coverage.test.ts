import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  NightwatchLedgerStore,
  ProcessTreeRegistry,
  analyzeUmamiRepository,
  buildRepairPrompt,
  clearExecutableResolverCache,
  evaluateCandidateReadiness,
  freezeIndependentEvidence,
  isProcessAlive,
  parseTirionUsage,
  replayStoredRun,
  resolveExecutable,
  runNightwatchPipeline,
  startReportServer,
  terminateProcessTree,
  verifyCommitBoundReceipt,
} from '../src/index.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(root: string): string {
  const git = resolveExecutable('git');
  const opts = { cwd: root, encoding: 'utf8' as const, windowsHide: true };
  execFileSync(git, ['init', '-b', 'main'], opts);
  execFileSync(git, ['config', 'user.email', 'ci@nightwatch.invalid'], opts);
  execFileSync(git, ['config', 'user.name', 'Nightwatch CI'], opts);
  execFileSync(git, ['add', '.'], opts);
  execFileSync(git, ['commit', '-m', 'init'], opts);
  return execFileSync(git, ['rev-parse', 'HEAD'], opts).trim();
}

function linkLocalNodeModules(root: string): void {
  const srcNm = path.resolve(process.cwd(), 'node_modules');
  const dstNm = path.join(root, 'node_modules');
  if (!fs.existsSync(dstNm)) {
    fs.symlinkSync(srcNm, dstNm, process.platform === 'win32' ? 'junction' : 'dir');
  }
}

afterEach(() => {
  delete process.env.NIGHTWATCH_TIRION_PATH;
  clearExecutableResolverCache();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows handle release delay
    }
  }
});

describe('Synthetic Umami date analyzer + local_static pipeline + replay server coverage', () => {
  test('analyzes synthetic date.ts + date.test.ts, runs local_static pipeline, and executes live HTTP replay', async () => {
    const repoRoot = makeTempDir('nw-ci-date-');
    const stateDir = makeTempDir('nw-ci-date-state-');
    fs.mkdirSync(path.join(repoRoot, 'src', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'node_modules\n', 'utf8');
    fs.writeFileSync(
      path.join(repoRoot, 'package.json'),
      JSON.stringify({ name: 'synth-date', version: '0.1.0', type: 'module' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoRoot, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' },
      }),
      'utf8',
    );

    fs.writeFileSync(
      path.join(repoRoot, 'src', 'lib', 'date.ts'),
      `export interface DateRange {
  startDate: Date;
  endDate: Date;
  value: string;
  unit: 'minute' | 'hour' | 'day';
  num?: number;
  offset?: number;
}

const MS: Record<string, number> = { minute: 60_000, hour: 3_600_000, day: 86_400_000 };
const DATE_FUNCTIONS: Record<string, { add: (d: Date, n: number) => Date }> = {
  minute: { add: (d, n) => new Date(d.getTime() + n * MS.minute) },
  hour: { add: (d, n) => new Date(d.getTime() + n * MS.hour) },
  day: { add: (d, n) => new Date(d.getTime() + n * MS.day) },
};

export function isInvalidDate(d: Date): boolean {
  return Number.isNaN(d.getTime());
}

export function getDateRangeValue(startDate: Date, endDate: Date): string {
  return \`range:\${startDate.getTime()}:\${endDate.getTime()}\`;
}

export function parseDateValue(value: string) {
  const match = value.match(/^(?<num>[0-9-]+)(?<unit>minute|hour|day)$/);
  if (!match?.groups) return null;
  return { num: +match.groups.num, unit: match.groups.unit as 'minute' | 'hour' | 'day' };
}

export function parseDateRange(value: string, _l?: string, _tz?: string, _f?: string, now = new Date()): DateRange {
  if (value.startsWith('range:')) {
    const [, s, e] = value.split(':');
    const startDate = new Date(Number(s));
    const endDate = new Date(Number(e));
    const diff = endDate.getTime() - startDate.getTime();
    const unit = diff <= MS.hour ? 'minute' : 'day';
    return { startDate, endDate, value, unit };
  }
  const parsed = parseDateValue(value)!;
  const startDate = new Date(now.getTime() - parsed.num * MS[parsed.unit]);
  return { startDate, endDate: now, value, unit: parsed.unit, num: parsed.num };
}

export function getOffsetDateRange(dateRange: DateRange, offset: number): DateRange {
  if (offset === 0) return dateRange;
  const { startDate, endDate, unit, num, value } = dateRange;

  const change = num * offset;
  const { add } = DATE_FUNCTIONS[unit];
  const { unit: originalUnit } = parseDateValue(value) || {};
  void originalUnit;

  return {
    ...dateRange,
    startDate: add(startDate, change),
    endDate: add(endDate, change),
    offset,
  };
}
`,
      'utf8',
    );

    fs.writeFileSync(
      path.join(repoRoot, 'src', 'lib', 'date.test.ts'),
      `import { describe, expect, test } from 'vitest';
import { getOffsetDateRange, parseDateRange } from './date';

const NOW = new Date('2026-07-24T12:00:00');

describe('date helpers', () => {
  test('shifts preset 7day range cleanly', () => {
    const r = parseDateRange('7day', undefined, undefined, undefined, NOW);
    const prev = getOffsetDateRange(r, -1);
    expect(prev.offset).toBe(-1);
    expect(Number.isNaN(prev.startDate.getTime())).toBe(false);
  });
});
`,
      'utf8',
    );

    linkLocalNodeModules(repoRoot);
    const baseCommit = initGitRepo(repoRoot);

    const analysis = analyzeUmamiRepository(repoRoot);
    expect(analysis.baseCommit).toBe(baseCommit);
    expect(analysis.findings.map((f) => f.findingId)).toContain('UMAMI-DATE-001');
    expect(analysis.findings.map((f) => f.findingId)).toContain('UMAMI-DATE-002');
    expect(analysis.timezoneAudit?.productionCodeCorrect).toBe(true);

    // Exercise generic rule branches in evidence-freezer
    for (const ruleId of ['typescript:S2871', 'typescript:S7773', 'typescript:S6638', 'typescript:S8786']) {
      const evDir = makeTempDir('nw-ev-gen-');
      const bundle = freezeIndependentEvidence({
        runId: `gen-${ruleId.replace(/:/g, '-')}`,
        stateDir: evDir,
        worktreeRootDir: path.join(evDir, 'worktrees'),
        analysis: {
          ...analysis,
          source: 'sonarcloud',
          selectedFinding: { ...analysis.selectedFinding, findingId: `f-${ruleId}`, ruleId },
        },
      });
      expect(fs.existsSync(bundle.reproTestPath)).toBe(true);
    }

    // Run full local_static pipeline
    process.env.VITEST = 'true';
    const summary = await runNightwatchPipeline({
      repoRoot,
      stateDir,
      runId: 'ci-local-date-1',
      findingSource: 'local_static',
      repairDriver: 'deterministic_test_patch',
      maxBudgetUsd: 1.5,
      maxAttempts: 2,
    });

    expect(summary.status).toBe('succeeded');
    expect(summary.replay?.differentialVerdict).toBe('fixed');
    expect(summary.receipt).toBeDefined();
    expect(
      verifyCommitBoundReceipt(summary.receipt!, path.join(stateDir, 'mirror.git')).valid,
    ).toBe(true);

    // Re-running an already succeeded run returns cached succeeded state
    const rerun = await runNightwatchPipeline({
      repoRoot,
      stateDir,
      runId: 'ci-local-date-1',
      findingSource: 'local_static',
      repairDriver: 'deterministic_test_patch',
    });
    expect(rerun.status).toBe('succeeded');

    // Exercise replayStoredRun + HTTP report server endpoints end-to-end
    const directReplay = await replayStoredRun(stateDir, 'ci-local-date-1');
    expect(directReplay.receiptVerification.valid).toBe(true);
    expect(directReplay.replay.differentialVerdict).toBe('fixed');

    const srv = await startReportServer({ stateDir, port: 0 });
    try {
      const rootHtml = await fetch(`${srv.baseUrl}/`);
      expect(rootHtml.status).toBe(200);
      expect(await rootHtml.text()).toContain('ci-local-date-1');

      const runsResp = await fetch(`${srv.baseUrl}/api/runs`);
      expect(runsResp.status).toBe(200);
      const runsBody = (await runsResp.json()) as { runs: unknown[] };
      expect(runsBody.runs.length).toBe(1);

      const singleResp = await fetch(`${srv.baseUrl}/api/runs/ci-local-date-1`);
      expect(singleResp.status).toBe(200);

      const missingResp = await fetch(`${srv.baseUrl}/api/runs/does-not-exist`);
      expect(missingResp.status).toBe(404);

      const replayResp = await fetch(`${srv.baseUrl}/api/replay/ci-local-date-1`, {
        method: 'POST',
      });
      expect(replayResp.status).toBe(200);
      const replayBody = (await replayResp.json()) as {
        replay: { differentialVerdict: string };
        receiptVerification: { valid: boolean };
      };
      expect(replayBody.receiptVerification.valid).toBe(true);
      expect(replayBody.replay.differentialVerdict).toBe('fixed');
    } finally {
      await srv.close();
    }

    // Exercise ledger spend release & readiness blockers
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    try {
      const r = ledger.reservePrelaunchSpend({
        runId: 'stale-spend-run',
        attemptIndex: 1,
        reserveUsd: 0.25,
        maxBudgetUsd: 1.0,
        maxAttempts: 2,
      });
      expect(r.status).toBe('reserved');
      expect(ledger.releaseStaleReservations('stale-spend-run')).toBe(1);
    } finally {
      ledger.close();
    }

    const blocked = evaluateCandidateReadiness({
      replay: summary.replay!,
      sonar: summary.sonar!,
      baseCommit: summary.analysis!.baseCommit,
      headCommit: summary.repair!.headCommit!,
      currentRepoHeadCommit: 'drifted-head-sha',
    });
    expect(blocked.ready).toBe(false);
    expect(blocked.prState).toBe('draft');
  }, 120_000);
});

describe('Tirion runner invocation via controlled stub executable + ProcessTreeRegistry cleanup', () => {
  test('executes tirion driver path end-to-end with stub binary verifying cost settlement and sandbox invariants', async () => {
    const repoRoot = makeTempDir('nw-tirion-stub-repo-');
    const stateDir = makeTempDir('nw-tirion-stub-state-');
    const binDir = makeTempDir('nw-tirion-stub-bin-');

    fs.mkdirSync(path.join(repoRoot, 'src', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'node_modules\n', 'utf8');
    fs.writeFileSync(
      path.join(repoRoot, 'package.json'),
      JSON.stringify({ name: 'stub-proj', version: '0.1.0', type: 'module' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoRoot, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'lib', 'format.ts'),
      `export function parseTime(val: number) {
  const days = ~~(val / 86400);
  const hours = ~~(val / 3600) - days * 24;
  const minutes = ~~(val / 60) - days * 1440 - hours * 60;
  const seconds = ~~val - days * 86400 - hours * 3600 - minutes * 60;
  const ms = (val - ~~val) * 1000;
  return { days, hours, minutes, seconds, ms };
}
`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'lib', 'format.test.ts'),
      `import { expect, test } from 'vitest';
import { parseTime } from './format';
test('parseTime basic', () => {
  expect(parseTime(3661)).toEqual({ days: 0, hours: 1, minutes: 1, seconds: 1, ms: 0 });
});
`,
      'utf8',
    );

    linkLocalNodeModules(repoRoot);
    initGitRepo(repoRoot);

    // Create a cross-platform stub tirion script that edits format.ts and writes valid result-json
    const stubJs = path.join(binDir, 'stub-tirion.mjs');
    fs.writeFileSync(
      stubJs,
      `import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const cIdx = args.indexOf('-C');
const workDir = cIdx >= 0 ? args[cIdx + 1] : process.cwd();
const rIdx = args.indexOf('--result-file');
const resFile = rIdx >= 0 ? args[rIdx + 1] : null;
const target = path.join(workDir, 'src', 'lib', 'format.ts');
const src = fs.readFileSync(target, 'utf8')
  .replace(/~~\\(([^)]+)\\)/g, 'Math.trunc($1)')
  .replace(/~~([A-Za-z_$][\\w$]*)/g, 'Math.trunc($1)');
fs.writeFileSync(target, src, 'utf8');
const payload = {
  session_id: 'sess_stub_001',
  exit_code: 0,
  provider: 'claude_code',
  effective_model: 'claude-haiku-4-5-20251001',
  model_steps: 2,
  sandbox_degraded: false,
  approval_bypass: false,
  tools: { calls: 2, successes: 2, errors: 0 },
  usage: { session: { input_tokens: 1000, output_tokens: 200, estimated_usd_micros: 12000 } },
};
if (resFile) fs.writeFileSync(resFile, JSON.stringify(payload), 'utf8');
process.stdout.write(JSON.stringify(payload) + '\\n');
`,
      'utf8',
    );

    const isWin = process.platform === 'win32';
    const stubBin = path.join(binDir, isWin ? 'tirion-stub.cmd' : 'tirion-stub.sh');
    if (isWin) {
      fs.writeFileSync(stubBin, `@echo off\r\n"${process.execPath}" "${stubJs}" %*\r\n`, 'utf8');
    } else {
      fs.writeFileSync(stubBin, `#!/usr/bin/env sh\nexec "${process.execPath}" "${stubJs}" "$@"\n`, 'utf8');
      fs.chmodSync(stubBin, 0o700);
    }

    // Note: on Windows .cmd files need cmd or node; instead test directly only on POSIX or use node.exe shim?
    // Wait: execFile/spawn without shell cannot run .cmd directly on Windows, so skip stub spawn on win32 if .cmd
    if (!isWin) {
      process.env.NIGHTWATCH_TIRION_PATH = stubBin;
      clearExecutableResolverCache();

      const mockFetch = (async (url: string | URL) => {
        const u = String(url);
        if (u.includes('project_branches')) {
          return new Response(
            JSON.stringify({ branches: [{ name: 'main', isMain: true, commit: { sha: 'abc' } }] }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            total: 1,
            issues: [
              {
                key: 'k-stub',
                rule: 'typescript:S7767',
                severity: 'MAJOR',
                component: 'stub-proj:src/lib/format.ts',
                project: 'stub-proj',
                line: 2,
                message: 'Use Math.trunc',
                type: 'CODE_SMELL',
                status: 'OPEN',
              },
            ],
          }),
          { status: 200 },
        );
      }) as typeof fetch;

      const summary = await runNightwatchPipeline({
        repoRoot,
        stateDir,
        runId: 'ci-tirion-stub-1',
        findingSource: 'sonarcloud',
        sonarProjectKey: 'stub-proj',
        repairDriver: 'tirion',
        fetchImpl: mockFetch,
        maxBudgetUsd: 1.0,
        maxAttempts: 1,
      });
      expect(summary.status).toBe('succeeded');
      expect(summary.repair?.attempts[0]?.tirionSessionId).toBe('sess_stub_001');
      expect(summary.repair?.totalCostUsd).toBeCloseTo(0.012, 4);
    }

    // Exercise buildRepairPrompt & parseTirionUsage across all rule families
    expect(parseTirionUsage(null)).toBeNull();
    expect(parseTirionUsage({ usage: { session: { estimated_usd_micros: -1 } } })).toBeNull();
    const parsedUsage = parseTirionUsage({
      provider: 'claude_code',
      effective_model: 'claude-haiku-4-5-20251001',
      model_steps: 4,
      tools: { calls: 3 },
      sandbox_degraded: false,
      approval_bypass: false,
      usage: { session: { input_tokens: 500, output_tokens: 100, estimated_usd_micros: 25000 } },
    });
    expect(parsedUsage?.estimatedUsd).toBe(0.025);
    expect(parsedUsage?.modelSteps).toBe(4);

    const baseAnalysisForPrompts = {
      repoRoot,
      baseCommit: 'a'.repeat(40),
      analyzedAt: new Date().toISOString(),
      findings: [],
      publicTestCoverage: [],
      selectedFinding: {
        findingId: 'sonar_s7767',
        ruleId: 'typescript:S7767',
        severity: 'medium' as const,
        file: 'src/lib/format.ts',
        symbol: 'parseTime',
        line: 5,
        column: 1,
        title: 'Use Math.trunc instead of ~~',
        summary: '5 issues',
        evidenceSnippet: 'const days = ~~(val / 86400);',
        rootCause: '32-bit overflow',
        expectedContract: 'Use Math.trunc',
        fingerprint: 'fp1',
        sonarIssueKey: 'key1',
        relatedSonarIssueKeys: ['key2'],
        sonarLines: [5, 6],
      },
    };
    expect(buildRepairPrompt(baseAnalysisForPrompts, 1, null)).toContain('Math.trunc');
    expect(buildRepairPrompt(baseAnalysisForPrompts, 2, 'attempt 1 failed')).toContain('PREVIOUS ATTEMPT 1');
    expect(
      buildRepairPrompt(
        {
          ...baseAnalysisForPrompts,
          selectedFinding: {
            ...baseAnalysisForPrompts.selectedFinding,
            findingId: 'UMAMI-DATE-001',
            ruleId: 'ts-strict-null-arithmetic/optional-num-nan',
            file: 'src/lib/date.ts',
            symbol: 'getOffsetDateRange',
          },
        },
        1,
        null,
      ),
    ).toContain('getOffsetDateRange');
    expect(
      buildRepairPrompt(
        {
          ...baseAnalysisForPrompts,
          selectedFinding: {
            ...baseAnalysisForPrompts.selectedFinding,
            findingId: 'sonar_s2871',
            ruleId: 'typescript:S2871',
            file: 'src/lib/list.ts',
            symbol: 'sortItems',
          },
        },
        1,
        null,
      ),
    ).toContain('typescript:S2871');

    // ProcessTreeRegistry terminateAll coverage
    const reg = new ProcessTreeRegistry();
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    reg.register(child);
    expect(reg.activePids()).toContain(child.pid!);
    expect(isProcessAlive(child.pid!)).toBe(true);
    await reg.terminateAll('ci-coverage-cleanup');
    await new Promise((r) => setTimeout(r, 300));
    expect(isProcessAlive(child.pid!)).toBe(false);
    // Terminating already-exited PID returns already-exited
    const already = await terminateProcessTree(child.pid!, { reason: 'already-dead' });
    expect(already.terminated).toBe(true);
    expect(already.method).toBe('already-exited');
  }, 120_000);
});
