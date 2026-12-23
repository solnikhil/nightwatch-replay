import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  NightwatchLedgerStore,
  OmegaCheckpointEngine,
  ProcessTreeRegistry,
  VERIFIER_VERSION,
  benchmarkS8786Differential,
  buildMorningReport,
  buildPrBodyMarkdown,
  computeReceiptDigest,
  deriveAdversarialTemplatesForRegex,
  determineEvidenceKind,
  evaluateGrowthCurve,
  extractRegexLiteralsAtLines,
  freezeIndependentEvidence,
  inferLegacyEvidenceKind,
  issueCommitBoundReceipt,
  minimizeIndependentInput,
  renderMorningReportHtml,
  renderNineAmHtmlReport,
  updateGitHubPrBody,
  type AnalysisResult,
  type CommitBoundReceipt,
  type DifferentialReplayResult,
  type FrozenEvidenceBundle,
  type StaticFinding,
} from '../src/index.js';
import type { NineAmReportData } from '../src/report-html.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function linkNodeModules(repoRoot: string): void {
  const srcNodeModules = path.resolve(process.cwd(), 'node_modules');
  const dstNodeModules = path.join(repoRoot, 'node_modules');
  try {
    fs.symlinkSync(srcNodeModules, dstNodeModules, 'junction');
  } catch {
    try {
      fs.symlinkSync(srcNodeModules, dstNodeModules);
    } catch {
      // best effort
    }
  }
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows locks during cleanup
    }
  }
});

describe('Evidence integrity guards: proxy oracle cannot return', () => {
  test('src/input-minimizer.ts contains no synthetic proxy loop or binary_search_string_length', () => {
    const srcPath = path.resolve(process.cwd(), 'src', 'input-minimizer.ts');
    const source = fs.readFileSync(srcPath, 'utf8');
    expect(source).not.toContain('acc += i % 7');
    expect(source).not.toContain('Proxy oracle');
    expect(source).not.toContain('binary_search_string_length');
    expect(source).not.toContain('minimizeS8786OrFallback');
  });

  test('S7773, S6638, and unknown rules return not_applicable without fabricating inputs', async () => {
    const repoRoot = makeTempDir('nw-na-');
    const registry = new ProcessTreeRegistry();

    for (const ruleId of ['typescript:S7773', 'typescript:S6638', 'typescript:S9999']) {
      const finding: StaticFinding = {
        findingId: `f_${ruleId.replace(':', '_')}`,
        ruleId,
        severity: 'medium',
        file: 'src/lib/colors.ts',
        symbol: 'hex2RGB',
        line: 30,
        column: 0,
        title: `Finding ${ruleId}`,
        summary: 'summary',
        evidenceSnippet: 'parseInt(x, 16)',
        rootCause: 'static rule',
        expectedContract: 'Number.parseInt',
        fingerprint: `${ruleId}::src/lib/colors.ts::hex2RGB::30`,
      };
      const res = await minimizeIndependentInput({ repoRoot, finding, processRegistry: registry });
      expect(res.status).toBe('not_applicable');
      expect(res.strategy).toBe('not_applicable');
      expect(res.notApplicableReason).toBeTruthy();
      expect(res.minimalInput).toBe('');
      expect(res.evaluationsCount).toBe(0);
    }
  });
});

describe('Real S8786 super-linear growth oracle & differential benchmark', () => {
  test('evaluateGrowthCurve distinguishes quadratic, exponential, and linear timing curves', () => {
    const quadratic = evaluateGrowthCurve({
      ladderKind: 'polynomial',
      timedOut: false,
      measurements: [
        { inputLength: 1000, medianMs: 0.9, runsMs: [0.8, 0.9, 0.9, 1.0, 1.0] },
        { inputLength: 2000, medianMs: 3.6, runsMs: [3.5, 3.6, 3.6, 3.7, 3.8] },
        { inputLength: 4000, medianMs: 14.5, runsMs: [14.1, 14.4, 14.5, 14.8, 15.0] },
        { inputLength: 8000, medianMs: 59.0, runsMs: [58.0, 58.8, 59.0, 60.1, 61.0] },
      ],
    });
    expect(quadratic.superLinear).toBe(true);
    expect(quadratic.medianGrowthRatio).toBeGreaterThanOrEqual(3.5);

    const linear = evaluateGrowthCurve({
      ladderKind: 'polynomial',
      timedOut: false,
      measurements: [
        { inputLength: 1000, medianMs: 0.02, runsMs: [0.02, 0.02, 0.02, 0.03, 0.03] },
        { inputLength: 2000, medianMs: 0.04, runsMs: [0.04, 0.04, 0.04, 0.05, 0.05] },
        { inputLength: 4000, medianMs: 0.08, runsMs: [0.08, 0.08, 0.08, 0.09, 0.09] },
        { inputLength: 8000, medianMs: 0.16, runsMs: [0.15, 0.16, 0.16, 0.17, 0.17] },
      ],
    });
    expect(linear.superLinear).toBe(false);

    const linearSlow = evaluateGrowthCurve({
      ladderKind: 'polynomial',
      timedOut: false,
      measurements: [
        { inputLength: 1000, medianMs: 2.0, runsMs: [2.0, 2.0, 2.0] },
        { inputLength: 2000, medianMs: 4.0, runsMs: [4.0, 4.0, 4.0] },
        { inputLength: 4000, medianMs: 8.1, runsMs: [8.0, 8.1, 8.2] },
        { inputLength: 8000, medianMs: 16.2, runsMs: [16.0, 16.2, 16.3] },
      ],
    });
    expect(linearSlow.superLinear).toBe(false);

    const exponential = evaluateGrowthCurve({
      ladderKind: 'exponential',
      timedOut: false,
      measurements: [
        { inputLength: 12, medianMs: 0.05, runsMs: [0.05, 0.05, 0.05] },
        { inputLength: 16, medianMs: 0.7, runsMs: [0.7, 0.7, 0.7] },
        { inputLength: 20, medianMs: 11.2, runsMs: [11.0, 11.2, 11.4] },
        { inputLength: 24, medianMs: 180.0, runsMs: [178, 180, 182] },
      ],
    });
    expect(exponential.superLinear).toBe(true);

    const timedOut = evaluateGrowthCurve({
      ladderKind: 'polynomial',
      timedOut: true,
      measurements: [{ inputLength: 1000, medianMs: 5.0, runsMs: [5.0] }],
    });
    expect(timedOut.superLinear).toBe(true);
  });

  test('deriveAdversarialTemplatesForRegex and extractRegexLiteralsAtLines handle Umami regexes', () => {
    const dir = makeTempDir('nw-ast-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'sample.ts'),
      'export const f = (s: string) => s.replace(/\\/+$/, "");\n',
      'utf8',
    );
    const extracted = extractRegexLiteralsAtLines(dir, 'src/sample.ts', [1]);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]!.literal).toBe('/\\/+$/');
    const templates = deriveAdversarialTemplatesForRegex(extracted[0]!.pattern);
    expect(templates.some((t) => t.repeatUnit === '/' && t.suffix === 'a')).toBe(true);
    expect(deriveAdversarialTemplatesForRegex('\\{([^}]+)}')[0]?.repeatUnit).toBe('{');
    expect(deriveAdversarialTemplatesForRegex('\\W*20\\d{2}\\W*').some((t) => t.repeatUnit === ' ')).toBe(true);
  });

  test(
    'benchmarkS8786Differential proves base quadratic vs candidate linear on real target function, and marks linear regex not_applicable',
    async () => {
      const baseDir = makeTempDir('nw-s8786-base-');
      const candDir = makeTempDir('nw-s8786-cand-');
      for (const dir of [baseDir, candDir]) {
        fs.mkdirSync(path.join(dir, 'src', 'lib'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'tsconfig.json'),
          JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' } }),
        );
        linkNodeModules(dir);
      }

      fs.writeFileSync(
        path.join(baseDir, 'src', 'lib', 'trim.ts'),
        'export function trimEndDigits(key: string) {\n  return key.replace(/\\d+$/, "");\n}\n',
      );
      fs.writeFileSync(
        path.join(candDir, 'src', 'lib', 'trim.ts'),
        [
          'export function trimEndDigits(key: string) {',
          '  let end = key.length;',
          '  while (end > 0 && key.charCodeAt(end - 1) >= 48 && key.charCodeAt(end - 1) <= 57) end--;',
          '  return key.slice(0, end);',
          '}',
        ].join('\n'),
      );

      const finding: StaticFinding = {
        findingId: 'sonar_s8786_trim',
        ruleId: 'typescript:S8786',
        severity: 'medium',
        file: 'src/lib/trim.ts',
        symbol: 'trimEndDigits',
        line: 2,
        column: 0,
        title: 'Simplify super-linear regex',
        summary: 'S8786',
        evidenceSnippet: 'key.replace(/\\d+$/, "")',
        rootCause: 'quadratic backtracking',
        expectedContract: 'linear scan',
        fingerprint: 'typescript:S8786::src/lib/trim.ts::trimEndDigits::2',
        sonarLines: [2],
      };

      const registry = new ProcessTreeRegistry();
      const diff = await benchmarkS8786Differential({
        baseWorktreeDir: baseDir,
        candidateWorktreeDir: candDir,
        finding,
        processRegistry: registry,
      });

      expect(diff).not.toBeNull();
      expect(diff!.reproduced).toBe(true);
      expect(diff!.evidenceKind).toBe('behavioral_replay');
      expect(diff!.probeMode).toBe('target_function');
      expect(diff!.base.superLinear).toBe(true);
      expect(diff!.candidate?.superLinear).toBe(false);
      expect(diff!.candidateRegexRemoved).toBe(true);

      // Verify a genuinely linear regex is NOT falsely reported as super-linear
      fs.writeFileSync(
        path.join(baseDir, 'src', 'lib', 'linear.ts'),
        'export function matchLinear(s: string) {\n  return /^\\d+$/.test(s);\n}\n',
      );
      const linearMin = await minimizeIndependentInput({
        repoRoot: baseDir,
        finding: {
          ...finding,
          findingId: 'sonar_s8786_linear',
          file: 'src/lib/linear.ts',
          symbol: 'matchLinear',
        },
        processRegistry: registry,
      });
      expect(linearMin.status).toBe('not_applicable');
      expect(linearMin.strategy).toBe('not_applicable');

      // Verify frozen behavioral S8786 evidence script fails on base and passes on candidate
      const min = await minimizeIndependentInput({
        repoRoot: baseDir,
        finding,
        processRegistry: registry,
      });
      expect(min.status).toBe('minimized');
      expect(min.probeMode).toBe('target_function');
      const stateDir = makeTempDir('nw-s8786-ev-');
      const analysis: AnalysisResult = {
        repoRoot: baseDir,
        baseCommit: '1'.repeat(40),
        analyzedAt: new Date().toISOString(),
        findings: [finding],
        selectedFinding: finding,
        publicTestCoverage: [],
        source: 'sonarcloud',
      };
      const bundle = freezeIndependentEvidence({
        runId: 's8786-beh',
        stateDir,
        worktreeRootDir: path.join(stateDir, 'worktrees'),
        analysis,
        minimization: min,
      });
      expect(bundle.evidenceKind).toBe('behavioral_replay');

      const tsxCli = path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
      let baseExitFailed = false;
      try {
        execFileSync(process.execPath, [tsxCli, bundle.reproTestPath], {
          env: { ...process.env, NIGHTWATCH_TARGET_WORKTREE: baseDir },
          encoding: 'utf8',
        });
      } catch {
        baseExitFailed = true;
      }
      expect(baseExitFailed).toBe(true);

      const candOut = execFileSync(process.execPath, [tsxCli, bundle.reproTestPath], {
        env: { ...process.env, NIGHTWATCH_TARGET_WORKTREE: candDir },
        encoding: 'utf8',
      });
      const parsedOut = JSON.parse(candOut) as { failed: number; evidenceKind: string };
      expect(parsedOut.failed).toBe(0);
      expect(parsedOut.evidenceKind).toBe('behavioral_replay');
    },
    90000,
  );
});

describe('Evidence kind enforcement across receipts, PR bodies, and Morning Report', () => {
  test('static re-check is NEVER rendered as behavioral replay in PR body, receipt, 9AM report, or Morning Report', async () => {
    const repoDir = makeTempDir('nw-static-repo-');
    const stateDir = makeTempDir('nw-static-state-');
    fs.mkdirSync(path.join(repoDir, 'src', 'lib'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'src', 'lib', 'colors.ts'),
      'export function hex2RGB(c: string) {\n  return parseInt(c, 16);\n}\n',
    );

    const finding: StaticFinding = {
      findingId: 'sonar_typescript_s7773__src_lib_colors_ts__hex2rgb__2',
      ruleId: 'typescript:S7773',
      severity: 'medium',
      file: 'src/lib/colors.ts',
      symbol: 'hex2RGB',
      line: 2,
      column: 0,
      title: 'Prefer `Number.parseInt` over `parseInt`.',
      summary: '1 SonarCloud issue for typescript:S7773',
      evidenceSnippet: 'return parseInt(c, 16);',
      rootCause: 'Prefer Number.parseInt',
      expectedContract: 'Use Number.parseInt',
      fingerprint: 'typescript:S7773::src/lib/colors.ts::hex2RGB::2',
      source: 'sonarcloud',
      sonarIssueKey: 'KEY_S7773',
      sonarLines: [2],
    };

    const analysis: AnalysisResult = {
      repoRoot: repoDir,
      baseCommit: 'a'.repeat(40),
      analyzedAt: new Date().toISOString(),
      findings: [finding],
      selectedFinding: finding,
      publicTestCoverage: [],
      source: 'sonarcloud',
    };

    const min = await minimizeIndependentInput({
      repoRoot: repoDir,
      finding,
      processRegistry: new ProcessTreeRegistry(),
    });
    expect(determineEvidenceKind(analysis, min)).toBe('static_recheck');

    const bundle = freezeIndependentEvidence({
      runId: 'static-run-1',
      stateDir,
      worktreeRootDir: path.join(stateDir, 'worktrees'),
      analysis,
      minimization: min,
    });
    expect(bundle.evidenceKind).toBe('static_recheck');

    const replay: DifferentialReplayResult = {
      replayId: 'rpl_static_1',
      runId: 'static-run-1',
      verifierVersion: VERIFIER_VERSION,
      evidenceKind: 'static_recheck',
      baseCommit: 'a'.repeat(40),
      headCommit: 'b'.repeat(40),
      evidenceSha256: bundle.evidenceSha256,
      base: {
        commit: 'a'.repeat(40),
        role: 'base',
        independentEvidencePassed: false,
        independentEvidenceExitCode: 1,
        independentEvidenceOutput: JSON.stringify({
          findingId: finding.findingId,
          evidenceKind: 'static_recheck',
          total: 2,
          passed: 1,
          failed: 1,
          results: [
            { name: 'typescript:S7773 static rule check at finding location', kind: 'defect', passed: false, error: 'Found bare parseInt' },
            { name: 'module imports', kind: 'regression', passed: true },
          ],
        }),
        publicTestsPassed: true,
        publicTestsExitCode: 0,
        publicTestsSummary: 'Tests  5 passed (5)',
        additiveTestsRun: [],
        additiveTestsPassed: true,
        additiveTestsOutput: '',
        durationMs: 100,
        executedAt: new Date().toISOString(),
      },
      head: {
        commit: 'b'.repeat(40),
        role: 'head',
        independentEvidencePassed: true,
        independentEvidenceExitCode: 0,
        independentEvidenceOutput: JSON.stringify({
          findingId: finding.findingId,
          evidenceKind: 'static_recheck',
          total: 2,
          passed: 2,
          failed: 0,
          results: [
            { name: 'typescript:S7773 static rule check at finding location', kind: 'defect', passed: true },
            { name: 'module imports', kind: 'regression', passed: true },
          ],
        }),
        publicTestsPassed: true,
        publicTestsExitCode: 0,
        publicTestsSummary: 'Tests  5 passed (5)',
        additiveTestsRun: [],
        additiveTestsPassed: true,
        additiveTestsOutput: '',
        durationMs: 100,
        executedAt: new Date().toISOString(),
      },
      differentialVerdict: 'fixed',
      protectedTestsAudit: {
        passed: true,
        preExistingCount: 10,
        modifiedFiles: [],
        deletedFiles: [],
        additiveTestFiles: [],
        snapshotDigest: 'c'.repeat(64),
      },
      executedAt: new Date().toISOString(),
    };

    const sonar = {
      status: 'passed' as const,
      graphAvailable: true,
      commitBound: true,
      expectedHeadCommit: 'b'.repeat(40),
      analyzedCommitSha: 'b'.repeat(40),
      hostUrl: 'https://sonarcloud.io',
      projectKey: 'solnikhil_umami',
      pullRequestKey: '8',
      qualityGateStatus: 'OK',
      newIssuesCount: 0,
      reason: 'Sonar PR candidate quality gate passed (OK) and commit-bound to candidate head.',
      recommendedPrState: 'ready' as const,
      checkedAt: new Date().toISOString(),
    };

    const repair = {
      succeeded: true,
      baseCommit: 'a'.repeat(40),
      headCommit: 'b'.repeat(40),
      branchName: 'nightwatch/static-run-1',
      worktreeDir: repoDir,
      patchSha256: 'd'.repeat(64),
      diffStat: 'src/lib/colors.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)',
      attempts: [],
      totalCostUsd: 0.03,
      protectedTestsAudit: replay.protectedTestsAudit,
    };

    // 1. PR body must NEVER say "Differential Replay Verdict", "replay fixed", or "base reproduced defect"
    const prBody = buildPrBodyMarkdown({
      runId: 'static-run-1',
      analysis,
      evidence: bundle,
      repair,
      replay,
      sonar,
      prState: 'draft',
    });
    expect(prBody).toContain('**Evidence Kind:** `static_recheck`');
    expect(prBody).toContain('static re-check: flagged construct removed; public tests pass; Sonar gate OK');
    expect(prBody).toContain('**Status:** `not_applicable`');
    expect(prBody.toLowerCase()).not.toContain('differential replay verdict');
    expect(prBody.toLowerCase()).not.toContain('base reproduced defect');
    expect(prBody.toLowerCase()).not.toContain('replay fixed');

    // 2. Receipt sets verifierVersion 0.3.0, evidenceKind static_recheck, and baseReproducedDefect = false
    const omega = await OmegaCheckpointEngine.open(stateDir);
    let receipt: CommitBoundReceipt;
    try {
      const { record } = await omega.ensureRun('static-run-1', repoDir);
      receipt = await issueCommitBoundReceipt({
        runId: 'static-run-1',
        omegaRunId: record.id,
        omegaEngine: omega,
        analysis,
        evidence: bundle,
        repair,
        replay,
        sonar,
        prCandidate: {
          idempotencyKey: 'idem-static-1',
          runId: 'static-run-1',
          findingId: finding.findingId,
          baseCommit: 'a'.repeat(40),
          headCommit: 'b'.repeat(40),
          branchName: 'nightwatch/static-run-1',
          prState: 'draft',
          sonarStatus: 'passed',
          title: 'fix(colors)',
          bodyMarkdown: prBody,
          createdNew: true,
          publishMode: 'github_draft_pr',
          prNumber: 8,
          prUrl: 'https://github.com/solnikhil/umami/pull/8',
          repoFullName: 'solnikhil/umami',
          reconciled: false,
          createdAt: new Date().toISOString(),
        },
        spendSummary: {
          maxBudgetUsd: 1,
          totalReservedUsd: 0.35,
          totalSettledUsd: 0.03,
          attemptsUsed: 1,
          maxAttempts: 2,
        },
      });
    } finally {
      omega.close();
    }

    expect(receipt.verifierVersion).toBe('nightwatch-replay/0.3.0');
    expect(receipt.evidenceKind).toBe('static_recheck');
    expect(receipt.baseReproducedDefect).toBe(false);

    // 3. Single-run 9AM HTML report must NOT claim FAIL (Reproduced) / PASS (Fixed)
    const nineAmData: NineAmReportData = {
      runId: 'static-run-1',
      omegaRunId: receipt.omegaRunId,
      generatedAt: new Date().toISOString(),
      stateDir,
      analysis,
      evidence: bundle,
      repair,
      replay,
      replayHistory: [replay],
      sonar,
      prCandidate: {
        idempotencyKey: 'idem-static-1',
        runId: 'static-run-1',
        findingId: finding.findingId,
        baseCommit: 'a'.repeat(40),
        headCommit: 'b'.repeat(40),
        branchName: 'nightwatch/static-run-1',
        prState: 'draft',
        sonarStatus: 'passed',
        title: 'fix(colors)',
        bodyMarkdown: prBody,
        createdNew: true,
        publishMode: 'github_draft_pr',
        prNumber: 8,
        prUrl: 'https://github.com/solnikhil/umami/pull/8',
        repoFullName: 'solnikhil/umami',
        reconciled: false,
        createdAt: new Date().toISOString(),
      },
      receipt,
      omegaCheckpoints: [],
    };
    const nineAmHtml = renderNineAmHtmlReport(nineAmData);
    expect(nineAmHtml).toContain('Static Re-check');
    expect(nineAmHtml).toContain('FLAGGED CONSTRUCT PRESENT');
    expect(nineAmHtml).toContain('CONSTRUCT REMOVED');
    expect(nineAmHtml).not.toContain('Base FAIL -&gt; Head PASS');
    expect(nineAmHtml).not.toContain('Base FAIL -> Head PASS');
    expect(nineAmHtml).not.toContain('>FAIL (Reproduced)<');
    expect(nineAmHtml).not.toContain('>PASS (Fixed)<');

    // 4. Morning Report splits counts by evidenceKind and never renders static re-check as behavioral replay
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    try {
      ledger.saveEvidenceBundle(bundle);
      ledger.recordReplay(replay);
      ledger.saveReceipt(receipt);
      ledger.stagePrCandidateIdempotent({
        idempotencyKey: 'idem-static-1',
        runId: 'static-run-1',
        findingId: finding.findingId,
        baseCommit: 'a'.repeat(40),
        headCommit: 'b'.repeat(40),
        branchName: 'nightwatch/static-run-1',
        prState: 'draft',
        sonarStatus: 'passed',
        title: 'fix(colors)',
        bodyMarkdown: prBody,
        publishMode: 'github_draft_pr',
        prNumber: 8,
        prUrl: 'https://github.com/solnikhil/umami/pull/8',
        repoFullName: 'solnikhil/umami',
      });
    } finally {
      ledger.close();
    }

    const morning = await buildMorningReport({ stateDir });
    expect(morning.shiftSummary.counts.behavioralReplayCandidates).toBe(0);
    expect(morning.shiftSummary.counts.staticRecheckCandidates).toBe(1);
    expect(morning.decisionQueue[0]!.evidenceKind).toBe('static_recheck');
    expect(morning.decisionQueue[0]!.minimization.status).toBe('not_applicable');

    const morningHtml = renderMorningReportHtml(morning, { mode: 'static' });
    expect(morningHtml).toContain('Evidence: 0 proved by replaying the bug, 1 by code check only, 0 by rerun statistics.');
    expect(morningHtml).toContain('It does not show how the code behaves when it runs.');
    expect(morningHtml).toContain('data-evidence-kind="static_recheck"');
    expect(morningHtml).toContain('static re-check: flagged construct removed; public tests pass; Sonar gate OK');
    expect(morningHtml).toContain('Not Applicable');
    expect(morningHtml).not.toContain('>FAIL (Reproduced)<');
    expect(morningHtml).not.toContain('>PASS (Fixed)<');
    expect(morningHtml).not.toContain('replay fixed');
    expect(morningHtml).not.toContain('base reproduced defect');
  });

  test('buildMorningReport discards legacy 0.1.0 proxy-timing minimization and classifies legacy static checks honestly', async () => {
    const stateDir = makeTempDir('nw-legacy-');
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    const unsignedReceipt: Omit<CommitBoundReceipt, 'receiptDigest'> = {
      receiptId: 'rcpt_legacy_1',
      schemaVersion: 1,
      verifierVersion: 'nightwatch-replay/0.1.0',
      runId: 'legacy-s8786-run',
      omegaRunId: 'omega_legacy_1',
      omegaProofReceiptId: 'opr_legacy_1',
      findingId: 'sonar_typescript_s8786__src_lib_share_ts__excludeshare',
      findingFingerprint: 'fp_legacy',
      repoRoot: '/fake',
      baseCommit: '1'.repeat(40),
      headCommit: '2'.repeat(40),
      evidenceBundleId: 'ev_legacy_1',
      evidenceSha256: 'a'.repeat(64),
      patchSha256: 'b'.repeat(64),
      protectedTestsDigest: 'c'.repeat(64),
      protectedTestsPreserved: true,
      additiveTestFiles: [],
      differentialVerdict: 'fixed',
      baseReproducedDefect: true,
      headFixedDefect: true,
      headPublicTestsPassed: true,
      sonarGate: {
        status: 'passed',
        graphAvailable: true,
        commitBound: true,
        expectedHeadCommit: '2'.repeat(40),
        analyzedCommitSha: '2'.repeat(40),
        hostUrl: 'https://sonarcloud.io',
        projectKey: 'solnikhil_umami',
        pullRequestKey: '6',
        qualityGateStatus: 'OK',
        newIssuesCount: 0,
        reason: 'OK',
        recommendedPrState: 'ready',
        checkedAt: '2026-12-21T22:15:00.000Z',
      },
      prState: 'draft',
      prIdempotencyKey: 'idem_legacy_1',
      spendSummary: {
        maxBudgetUsd: 1,
        totalReservedUsd: 0.35,
        totalSettledUsd: 0.05,
        attemptsUsed: 1,
        maxAttempts: 2,
      },
      issuedAt: '2026-12-21T22:15:01.000Z',
    };
    const legacyReceipt: CommitBoundReceipt = {
      ...unsignedReceipt,
      receiptDigest: computeReceiptDigest(unsignedReceipt),
    };
    // Cast legacy 0.1.0 proxy bundle stored on disk
    const legacyBundle = {
      bundleId: 'ev_legacy_1',
      runId: 'legacy-s8786-run',
      findingId: legacyReceipt.findingId,
      repoRoot: '/fake',
      baseCommit: '1'.repeat(40),
      evidenceDir: path.join(stateDir, 'evidence', 'ev_legacy_1'),
      reproTestPath: 'repro.test.mjs',
      findingJsonPath: 'finding.json',
      manifestPath: 'manifest.json',
      evidenceSha256: 'a'.repeat(64),
      files: [],
      frozenAt: '2026-12-21T22:14:00.000Z',
      minimization: {
        strategy: 'binary_search_string_length',
        findingId: legacyReceipt.findingId,
        ruleId: 'typescript:S8786',
        targetFile: 'src/lib/share.ts',
        symbol: 'excludeShareFilterParam',
        seedInput: '30000',
        minimalInput: '3515',
        minimalBoundaryNeighbor: '3514',
        evaluationsCount: 16,
        steps: [],
        pathConfirmed: true,
        pathLinesHit: [17],
        oracleDescription: 'old proxy',
        baseObservedFailure: '{"repeatCount":3515,"threshold":10}',
        expectedOracleContract: 'linear',
        durationMs: 120,
        minimizedAt: '2026-12-21T22:14:00.000Z',
      },
    } as unknown as FrozenEvidenceBundle;

    try {
      ledger.saveEvidenceBundle(legacyBundle);
      ledger.saveReceipt(legacyReceipt);
    } finally {
      ledger.close();
    }

    const report = await buildMorningReport({ stateDir });
    expect(report.decisionQueue).toHaveLength(1);
    const card = report.decisionQueue[0]!;
    expect(card.evidenceKind).toBe('static_recheck');
    expect(card.minimization.status).toBe('not_applicable');
    expect(card.minimization.available).toBe(false);
    expect(card.minimization.minimalInput).toBeNull();
    expect(card.minimization.boundaryNeighbor).toBeNull();
    expect(card.minimization.notApplicableReason).toContain('proxy-timing');

    const html = renderMorningReportHtml(report, { mode: 'static' });
    expect(html).not.toContain('3515');
    expect(html).not.toContain('3514');
    expect(html).toContain('Static Re-check');
    expect(html).toContain('Not Applicable');
  });

  test('inferLegacyEvidenceKind classifies static rule check output vs behavioral S7767', () => {
    expect(inferLegacyEvidenceKind({ ruleId: 'typescript:S7767' })).toBe('behavioral_replay');
    expect(inferLegacyEvidenceKind({ findingId: 'UMAMI-DATE-001' })).toBe('behavioral_replay');
    expect(inferLegacyEvidenceKind({ ruleId: 'typescript:S8786', replayOutput: 'static rule check' })).toBe('static_recheck');
    expect(inferLegacyEvidenceKind({ ruleId: 'typescript:S7773' })).toBe('static_recheck');
  });

  test('updateGitHubPrBody uses --body-file on allowlisted repo and rejects upstream', () => {
    const calls: string[][] = [];
    let bodySeen = '';
    updateGitHubPrBody({
      repoFullName: 'solnikhil/umami',
      prNumber: 6,
      bodyMarkdown: 'Updated body content',
      ghRunner: (args) => {
        calls.push(args);
        const idx = args.indexOf('--body-file');
        if (idx >= 0 && args[idx + 1]) {
          bodySeen = fs.readFileSync(args[idx + 1]!, 'utf8');
        }
        return '';
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('--body-file');
    expect(bodySeen).toBe('Updated body content');

    // Falls back to REST PATCH body=@file when `gh pr edit` fails due to missing read:project scope
    const fallbackCalls: string[][] = [];
    let fallbackBody = '';
    updateGitHubPrBody({
      repoFullName: 'solnikhil/umami',
      prNumber: 6,
      bodyMarkdown: 'Fallback body content',
      ghRunner: (args) => {
        fallbackCalls.push(args);
        if (args[0] === 'pr') {
          throw new Error('error: your authentication token is missing required scopes [read:project]');
        }
        const fArg = args.find((a) => a.startsWith('body=@'));
        if (fArg) {
          fallbackBody = fs.readFileSync(fArg.slice('body=@'.length), 'utf8');
        }
        return '';
      },
    });
    expect(fallbackCalls).toHaveLength(2);
    expect(fallbackCalls[1]).toContain('PATCH');
    expect(fallbackCalls[1]).toContain('repos/solnikhil/umami/pulls/6');
    expect(fallbackBody).toBe('Fallback body content');

    expect(() =>
      updateGitHubPrBody({
        repoFullName: 'umami-software/umami',
        prNumber: 6,
        bodyMarkdown: 'nope',
        ghRunner: () => '',
      }),
    ).toThrow(/forbidden upstream/i);
  });
});
