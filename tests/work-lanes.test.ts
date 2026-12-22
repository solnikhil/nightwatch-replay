import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  DEFAULT_FLAKY_STATISTICAL_RULE,
  DIFF_POLICY_MAX_ADDITIVE_TEST_LINES,
  DIFF_POLICY_MAX_PRODUCTION_LINES,
  NightwatchLedgerStore,
  OmegaCheckpointEngine,
  ProcessTreeRegistry,
  S8786_TEMPLATE_ID,
  S8786_TEMPLATE_VERSION,
  VERIFIER_VERSION,
  authorAdditiveTestWithTirion,
  buildAdditiveTestAuthoringPrompt,
  buildFlakyTestFinding,
  buildMorningReport,
  buildPrBodyMarkdown,
  buildRepairPrompt,
  buildRerunStatisticsEvidence,
  classifyBaseFailureKind,
  classifyFlakyCounts,
  clearExecutableResolverCache,
  computeWilsonCi95,
  deriveProposedAdditiveTestPath,
  detectFlakySuite,
  determineEvidenceKind,
  diagnoseFlakySuite,
  evaluateLaneAExpectedBehaviorSufficiency,
  freezeAdditiveEvidenceBundle,
  freezeFlakyEvidenceBundle,
  generateRuleGenericAdditiveTest,
  inferLegacyEvidenceKind,
  issueCommitBoundReceipt,
  prepareCleanLocalWorktree,
  rankAllSonarIssues,
  renderFlakyDiagnosisMarkdown,
  renderMorningReportHtml,
  renderNineAmHtmlReport,
  resolveExecutable,
  runDifferentialReplay,
  runNightwatchPipeline,
  runOvernightShift,
  runSingleIsolatedSuiteTrial,
  validateAdditiveRegressionTest,
  validateAdditiveTestNoSourceRead,
  validateAdditiveTestProvenancePolicy,
  validatePrAdditiveTestNoTimingAssertions,
  validateRepairScope,
  verifyCandidateFlakyReruns,
  verifyFrozenEvidenceIntegrity,
  type AnalysisResult,
  type CommitBoundReceipt,
  type DifferentialReplayResult,
  type FlakyDetectionResult,
  type FlakyDiagnosisResult,
  type NineAmReportData,
  type SonarFullRankingReport,
  type SonarRawIssue,
  type StaticFinding,
} from '../src/index.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function linkNodeModules(targetDir: string): void {
  const src = path.resolve(process.cwd(), 'node_modules');
  const dst = path.join(targetDir, 'node_modules');
  if (!fs.existsSync(dst)) {
    try {
      fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // best effort
    }
  }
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

describe('Verifier version & evidence integrity guards (0.3.0)', () => {
  test('provenance integrity guards: no finding-specific branches/tables, timing PR rejection, S2871 independent source rule, and developer_agent_authored fail-closed on GitHub', async () => {
    // 1. Source-code integrity guard: zero finding-specific branches or per-finding tables in shift path
    const laneASrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'lane-a-additive-test.ts'),
      'utf8',
    );
    expect(laneASrc).not.toContain('deterministic_author');
    expect(laneASrc).not.toContain('entryMap');
    expect(laneASrc).not.toContain('src/openapi/coverage.ts');
    expect(laneASrc).not.toContain('src/openapi/infer.ts');
    expect(laneASrc).not.toContain('src/tracker/error-utils.ts');
    expect(laneASrc).not.toContain('analyzeContractCoverage');
    expect(laneASrc).not.toContain('getExpectedPathParameters');

    const minimizerSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'input-minimizer.ts'),
      'utf8',
    );
    expect(minimizerSrc).not.toContain('KNOWN_PURE_UMAMI_INVOCATIONS');

    // 2. Timing-assertion guard rejects wall-clock / performance.now() in PR test files
    for (const badTiming of [
      `const t0 = performance.now(); expect(performance.now() - t0).toBeLessThan(10);`,
      `const start = Date.now(); expect(Date.now() - start).toBeLessThan(50);`,
      `const h = process.hrtime.bigint();`,
      `import { performance } from 'node:perf_hooks';`,
      `const elapsed = new Date().getTime() - 0;`,
      `console.time('x');`,
    ]) {
      const check = validatePrAdditiveTestNoTimingAssertions(badTiming);
      expect(check.ok).toBe(false);
      expect(check.timingAssertionsDetected).toBe(true);
      expect(check.matches.length).toBeGreaterThan(0);
    }
    const deterministicDateTest = `const d = new Date('2026-01-01T00:00:00.000Z'); expect(d.getTime()).toBe(1767225600000);`;
    expect(validatePrAdditiveTestNoTimingAssertions(deterministicDateTest).ok).toBe(true);

    // 3. validateRepairScope refuses any PR test file containing timing assertions
    const timingRepo = makeTempDir('nw-timing-pr-repo-');
    const timingState = makeTempDir('nw-timing-pr-state-');
    fs.mkdirSync(path.join(timingRepo, 'src', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(timingRepo, '.gitignore'), 'node_modules\n');
    fs.writeFileSync(path.join(timingRepo, 'src', 'lib', 're.ts'), 'export const f = (s: string) => s;\n');
    const timingBase = initGitRepo(timingRepo);
    const wt = prepareCleanLocalWorktree({
      repoRoot: timingRepo,
      stateDir: timingState,
      runId: 'timing-reject-run',
      baseCommit: timingBase,
      resetIfExists: true,
    });
    fs.writeFileSync(path.join(wt.worktreeDir, 'src', 'lib', 're.ts'), 'export const f = (s: string) => s.trim();\n');
    fs.writeFileSync(
      path.join(wt.worktreeDir, 'src', 'lib', 're.timing.additive.test.ts'),
      `import { expect, test } from 'vitest';\nimport { f } from './re';\ntest('timing', () => { const t0 = performance.now(); f('a'); expect(performance.now() - t0).toBeLessThan(5); });\n`,
    );
    expect(() =>
      validateRepairScope({
        worktreeDir: wt.worktreeDir,
        baseCommit: timingBase,
        targetFile: 'src/lib/re.ts',
        allowedAdditiveTestPath: 'src/lib/re.timing.additive.test.ts',
      }),
    ).toThrow(/forbidden timing\/wall-clock assertion/i);

    // 4. Provenance policy: developer_agent_authored impossible under --publish github; human_authored requires named author; template_generated requires id/version
    expect(() =>
      validateAdditiveTestProvenancePolicy({
        authoringMethod: 'developer_agent_authored',
        authorName: 'Gemini Neon',
        publishMode: 'github',
        githubPublishRepo: 'solnikhil/umami',
      }),
    ).toThrow(/Refusing developer_agent_authored/);

    expect(() =>
      validateAdditiveTestProvenancePolicy({
        authoringMethod: 'developer_agent_authored',
        authorName: 'Gemini Neon',
        githubPublishRepo: 'solnikhil/umami',
      }),
    ).toThrow(/Refusing developer_agent_authored/);

    // Allowed in explicit local mode only
    expect(() =>
      validateAdditiveTestProvenancePolicy({
        authoringMethod: 'developer_agent_authored',
        authorName: 'Gemini Neon',
        publishMode: 'local',
      }),
    ).not.toThrow();

    expect(() =>
      validateAdditiveTestProvenancePolicy({
        authoringMethod: 'human_authored',
        authorName: '',
      }),
    ).toThrow(/named human author/i);

    expect(() =>
      validateAdditiveTestProvenancePolicy({
        authoringMethod: 'human_authored',
        authorName: 'agent',
      }),
    ).toThrow(/named human author/i);

    expect(() =>
      validateAdditiveTestProvenancePolicy({
        authoringMethod: 'human_authored',
        authorName: 'Nikhil',
      }),
    ).not.toThrow();

    expect(() =>
      validateAdditiveTestProvenancePolicy({
        authoringMethod: 'template_generated',
        templateId: '',
        templateVersion: '1.0.0',
      }),
    ).toThrow(/templateId and templateVersion/);

    expect(() =>
      validateAdditiveTestProvenancePolicy({
        authoringMethod: 'tirion_authored',
        authoringSessionId: null,
      }),
    ).toThrow(/authoringSessionId/);

    // Pipeline entry point itself refuses developer_agent_authored under --publish github
    await expect(
      runNightwatchPipeline({
        repoRoot: timingRepo,
        stateDir: timingState,
        runId: 'refuse-dev-agent-gh',
        publishMode: 'github',
        githubPublishRepo: 'solnikhil/umami',
        repairDriver: 'deterministic_test_patch',
        laneAAuthoredTest: {
          testSource: `import { test, expect } from 'vitest';\nimport { f } from './re';\ntest('x', () => expect(f('a')).toBe('a'));`,
          authoringMethod: 'developer_agent_authored',
          authorName: 'Gemini Neon',
          expectedBehaviorSources: ['type_contract'],
          expectedBehaviorRationale: 'test',
        },
      }),
    ).rejects.toThrow(/Refusing developer_agent_authored/);

    // 5. S2871 expected-behavior sufficiency requires recorded independent consumer/doc source
    const s2871Finding: StaticFinding = {
      findingId: 'f_s2871',
      ruleId: 'typescript:S2871',
      severity: 'medium',
      file: 'src/lib/sorter.ts',
      symbol: 'sortLabels',
      line: 2,
      column: 0,
      title: 'Provide localeCompare comparator',
      summary: 'S2871',
      evidenceSnippet: 'items.sort()',
      rootCause: 'Default sort',
      expectedContract: 'localeCompare',
      fingerprint: 'typescript:S2871::src/lib/sorter.ts::sortLabels::2',
      workLane: 'lane_a_additive_test',
    };

    const ruleOnly = evaluateLaneAExpectedBehaviorSufficiency(s2871Finding, {
      expectedBehaviorSources: ['sonar_rule_semantics', 'type_contract'],
      expectedBehaviorRationale: 'Sonar S2871 prefers localeCompare',
      independentBehaviorSource: null,
    });
    expect(ruleOnly.sufficient).toBe(false);
    expect(ruleOnly.downgradeReason).toContain('static_recheck');

    const withIndependentSource = evaluateLaneAExpectedBehaviorSufficiency(s2871Finding, {
      expectedBehaviorSources: ['consumer_contract'],
      expectedBehaviorRationale: 'Sidebar dropdown consumer renders labels in locale alphabetical order.',
      independentBehaviorSource: {
        kind: 'consumer_contract',
        reference: 'src/components/LabelMenu.tsx:42',
        statement: 'Consumer UI spec requires localeCompare alphabetical label ordering.',
      },
    });
    expect(withIndependentSource.sufficient).toBe(true);
  });

  test('VERIFIER_VERSION is bumped to nightwatch-replay/0.3.0', () => {
    expect(VERIFIER_VERSION).toBe('nightwatch-replay/0.3.0');
  });

  test('validateAdditiveTestNoSourceRead rejects source-text reading and missing target imports', () => {
    const sourceReadVariants = [
      `import fs from 'node:fs';\nimport { foo } from './foo';\nfs.readFileSync('src/lib/foo.ts', 'utf8');`,
      `import { readFile } from 'fs/promises';\nimport { foo } from './foo';\nawait readFile('src/lib/foo.ts');`,
      `import { foo } from './foo';\nconst fs = require('node:fs');\nfs.openSync('src/lib/foo.ts', 'r');`,
      `import { foo } from './foo';\ncreateReadStream('src/lib/foo.ts');`,
    ];
    for (const bad of sourceReadVariants) {
      const check = validateAdditiveTestNoSourceRead(bad, 'src/lib/foo.ts');
      expect(check.ok).toBe(false);
      expect(check.sourceTextReadDetected).toBe(true);
      expect(check.matches.length).toBeGreaterThan(0);
    }

    const noImport = `import { test, expect } from 'vitest';\ntest('x', () => expect(1).toBe(2));`;
    const noImportCheck = validateAdditiveTestNoSourceRead(noImport, 'src/lib/foo.ts');
    expect(noImportCheck.ok).toBe(false);
    expect(noImportCheck.importsTarget).toBe(false);

    const good = `import { test, expect } from 'vitest';\nimport { foo } from './foo';\ntest('[negative-control] ok', () => expect(foo('a')).toBe('a'));`;
    const goodCheck = validateAdditiveTestNoSourceRead(good, 'src/lib/foo.ts');
    expect(goodCheck.ok).toBe(true);
    expect(goodCheck.sourceTextReadDetected).toBe(false);
    expect(goodCheck.importsTarget).toBe(true);
  });

  test('classifyBaseFailureKind rejects import errors, timeouts, and environment errors; accepts only assertions', () => {
    const importErr = classifyBaseFailureKind({
      exitCode: 1,
      timedOut: false,
      vitestJson: {
        numFailedTests: 0,
        testResults: [{ status: 'failed', message: 'Error: Cannot find module "./missing"' }],
      },
      combinedOutput: 'Cannot find module "./missing"',
    });
    expect(importErr.kind).toBe('import_error');

    const envErr = classifyBaseFailureKind({
      exitCode: 1,
      timedOut: false,
      vitestJson: {
        numFailedTests: 1,
        testResults: [
          {
            status: 'failed',
            assertionResults: [
              {
                status: 'failed',
                failureMessages: ['PrismaClientInitializationError: Environment variable not found: DATABASE_URL'],
              },
            ],
          },
        ],
      },
      combinedOutput: 'DATABASE_URL missing',
    });
    expect(envErr.kind).toBe('environment_error');

    const timeoutErr = classifyBaseFailureKind({
      exitCode: 1,
      timedOut: true,
      vitestJson: null,
      combinedOutput: 'Test timed out in 5000ms',
    });
    expect(timeoutErr.kind).toBe('timeout');

    const noFail = classifyBaseFailureKind({
      exitCode: 0,
      timedOut: false,
      vitestJson: { numPassedTests: 1, numFailedTests: 0, testResults: [] },
      combinedOutput: '',
    });
    expect(noFail.kind).toBe('no_failure');

    const realAssertion = classifyBaseFailureKind({
      exitCode: 1,
      timedOut: false,
      vitestJson: {
        numFailedTests: 1,
        testResults: [
          {
            status: 'failed',
            assertionResults: [
              {
                fullName: '[defect] sorts with localeCompare',
                status: 'failed',
                failureMessages: ['AssertionError: expected [ "B", "a" ] to deeply equal [ "a", "B" ]'],
              },
            ],
          },
        ],
      },
      combinedOutput: 'AssertionError',
    });
    expect(realAssertion.kind).toBe('assertion');
  });

  test('rerun_statistics and static_recheck are NEVER rendered as behavioral replay across receipts, PR bodies, 9AM report, and Morning Report', async () => {
    const repoDir = makeTempDir('nw-rerun-repo-');
    const stateDir = makeTempDir('nw-rerun-state-');

    const detection: FlakyDetectionResult = {
      suiteFile: 'src/lib/timer.test.ts',
      repoRoot: repoDir,
      baseCommit: 'a'.repeat(40),
      tz: 'UTC',
      tzVariantsChecked: ['Asia/Kolkata'],
      runs: 20,
      passedRuns: 14,
      failedRuns: 6,
      flakeRate: 0.3,
      wilsonCi95: computeWilsonCi95(6, 20),
      classification: 'flaky',
      statisticalRule: DEFAULT_FLAKY_STATISTICAL_RULE,
      failingTestNames: ['flushes timer cleanly'],
      failingAssertions: ['AssertionError: expected 0 to be 1'],
      meanDurationMs: 120,
      minDurationMs: 90,
      maxDurationMs: 210,
      trials: [],
      tzVariantResults: [],
      detectedAt: new Date().toISOString(),
    };
    const diagnosis: FlakyDiagnosisResult = {
      suiteFile: 'src/lib/timer.test.ts',
      classification: 'flaky',
      rootCauseLocation: 'source_code',
      repairEligible: true,
      targetSourceFiles: ['src/lib/timer.ts'],
      failingAssertions: ['AssertionError: expected 0 to be 1'],
      sharedStateSignals: ['addEventListener_without_matching_remove'],
      timerSignals: ['setTimeout_usage'],
      orderDependenceChecked: true,
      orderDependenceObserved: false,
      orderDependenceDetail: 'Tested 2 shuffle seeds: 0/2 failed',
      environmentDependenceDetail: 'Passed under all checked TZ variants',
      summary: 'Uncleaned timer in src/lib/timer.ts caused 6/20 failures under TZ=UTC.',
      recommendedAction: 'tirion_repair',
      diagnosedAt: new Date().toISOString(),
    };
    const finding = buildFlakyTestFinding(detection, diagnosis);
    const rerunStats = buildRerunStatisticsEvidence({
      detection,
      diagnosis,
      candidateRuns: 20,
      candidateFailures: 0,
      diagnosisOnly: false,
    });
    expect(rerunStats.evidenceKind).toBe('rerun_statistics');
    expect(rerunStats.zeroFailureUpperBound95).toBeCloseTo(0.1391, 3);
    expect(rerunStats.pValueUnderBaseRate).toBeCloseTo(Math.pow(0.7, 20), 5);

    const analysis: AnalysisResult = {
      repoRoot: repoDir,
      baseCommit: 'a'.repeat(40),
      analyzedAt: new Date().toISOString(),
      findings: [finding],
      selectedFinding: finding,
      publicTestCoverage: [],
      source: 'local_static',
    };
    expect(determineEvidenceKind(analysis)).toBe('rerun_statistics');
    expect(inferLegacyEvidenceKind({ evidenceKind: 'rerun_statistics' })).toBe('rerun_statistics');

    const bundle = freezeFlakyEvidenceBundle({
      runId: 'flaky-run-1',
      stateDir,
      worktreeRootDir: path.join(stateDir, 'worktrees'),
      analysis,
      detection,
      diagnosis,
      candidateRuns: 20,
    });
    expect(bundle.evidenceKind).toBe('rerun_statistics');
    expect(verifyFrozenEvidenceIntegrity(bundle).valid).toBe(true);

    const replay: DifferentialReplayResult = {
      replayId: 'rpl_flaky_1',
      runId: 'flaky-run-1',
      verifierVersion: VERIFIER_VERSION,
      evidenceKind: 'rerun_statistics',
      workLane: 'lane_b_flaky_test',
      rerunStatistics: rerunStats,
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
          evidenceKind: 'rerun_statistics',
          runs: 20,
          failures: 6,
        }),
        publicTestsPassed: true,
        publicTestsExitCode: 0,
        publicTestsSummary: 'Tests 10 passed',
        additiveTestsRun: [],
        additiveTestsPassed: true,
        additiveTestsOutput: '',
        durationMs: 1200,
        executedAt: new Date().toISOString(),
      },
      head: {
        commit: 'b'.repeat(40),
        role: 'head',
        independentEvidencePassed: true,
        independentEvidenceExitCode: 0,
        independentEvidenceOutput: JSON.stringify({
          findingId: finding.findingId,
          evidenceKind: 'rerun_statistics',
          runs: 20,
          failures: 0,
        }),
        publicTestsPassed: true,
        publicTestsExitCode: 0,
        publicTestsSummary: 'Tests 10 passed',
        additiveTestsRun: [],
        additiveTestsPassed: true,
        additiveTestsOutput: '',
        durationMs: 1200,
        executedAt: new Date().toISOString(),
      },
      differentialVerdict: 'fixed',
      protectedTestsAudit: {
        passed: true,
        preExistingCount: 5,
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
      pullRequestKey: '99',
      qualityGateStatus: 'OK',
      newIssuesCount: 0,
      reason: 'OK',
      recommendedPrState: 'ready' as const,
      checkedAt: new Date().toISOString(),
    };
    const repair = {
      succeeded: true,
      baseCommit: 'a'.repeat(40),
      headCommit: 'b'.repeat(40),
      branchName: 'nightwatch/flaky-run-1',
      worktreeDir: repoDir,
      patchSha256: 'd'.repeat(64),
      diffStat: 'src/lib/timer.ts | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)',
      attempts: [],
      totalCostUsd: 0.04,
      protectedTestsAudit: replay.protectedTestsAudit,
    };

    // 1. PR body must show rerun_statistics with base vs candidate rates, NEVER behavioral replay
    const prBody = buildPrBodyMarkdown({
      runId: 'flaky-run-1',
      analysis,
      evidence: bundle,
      repair,
      replay,
      sonar,
      prState: 'draft',
    });
    expect(prBody).toContain('**Evidence Kind:** `rerun_statistics`');
    expect(prBody).toContain('6/20 (30.0%)');
    expect(prBody).toContain('0/20 (0.0%)');
    expect(prBody).toContain('<= 13.9%');
    expect(prBody.toLowerCase()).not.toContain('behavioral_replay');
    expect(prBody.toLowerCase()).not.toContain('differential replay verdict');
    expect(prBody.toLowerCase()).not.toContain('base reproduced defect');

    // 2. Receipt sets evidenceKind = rerun_statistics, baseReproducedDefect = false
    const omega = await OmegaCheckpointEngine.open(stateDir);
    let receipt: CommitBoundReceipt;
    try {
      const { record } = await omega.ensureRun('flaky-run-1', repoDir);
      receipt = await issueCommitBoundReceipt({
        runId: 'flaky-run-1',
        omegaRunId: record.id,
        omegaEngine: omega,
        analysis,
        evidence: bundle,
        repair,
        replay,
        sonar,
        prCandidate: {
          idempotencyKey: 'idem-flaky-1',
          runId: 'flaky-run-1',
          findingId: finding.findingId,
          baseCommit: 'a'.repeat(40),
          headCommit: 'b'.repeat(40),
          branchName: 'nightwatch/flaky-run-1',
          prState: 'draft',
          sonarStatus: 'passed',
          title: 'fix(timer): eliminate flaky timer',
          bodyMarkdown: prBody,
          createdNew: true,
          publishMode: 'github_draft_pr',
          prNumber: 99,
          prUrl: 'https://github.com/solnikhil/umami/pull/99',
          repoFullName: 'solnikhil/umami',
          reconciled: false,
          createdAt: new Date().toISOString(),
        },
        spendSummary: {
          maxBudgetUsd: 1,
          totalReservedUsd: 0.35,
          totalSettledUsd: 0.04,
          attemptsUsed: 1,
          maxAttempts: 2,
        },
      });
    } finally {
      omega.close();
    }
    expect(receipt.verifierVersion).toBe('nightwatch-replay/0.3.0');
    expect(receipt.evidenceKind).toBe('rerun_statistics');
    expect(receipt.baseReproducedDefect).toBe(false);

    // 3. 9AM single-run HTML report never renders rerun_statistics as behavioral replay
    const nineAmData: NineAmReportData = {
      runId: 'flaky-run-1',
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
        idempotencyKey: 'idem-flaky-1',
        runId: 'flaky-run-1',
        findingId: finding.findingId,
        baseCommit: 'a'.repeat(40),
        headCommit: 'b'.repeat(40),
        branchName: 'nightwatch/flaky-run-1',
        prState: 'draft',
        sonarStatus: 'passed',
        title: 'fix(timer): eliminate flaky timer',
        bodyMarkdown: prBody,
        createdNew: true,
        publishMode: 'github_draft_pr',
        prNumber: 99,
        prUrl: 'https://github.com/solnikhil/umami/pull/99',
        repoFullName: 'solnikhil/umami',
        reconciled: false,
        createdAt: new Date().toISOString(),
      },
      receipt,
      omegaCheckpoints: [],
    };
    const nineAmHtml = renderNineAmHtmlReport(nineAmData);
    expect(nineAmHtml).toContain('Rerun Statistics');
    expect(nineAmHtml).toContain('6/20 FAILED');
    expect(nineAmHtml).toContain('0/20 FAILED');
    expect(nineAmHtml).not.toContain('Base FAIL -&gt; Head PASS');
    expect(nineAmHtml).not.toContain('>FAIL (Reproduced)<');
    expect(nineAmHtml).not.toContain('>PASS (Fixed)<');

    // 4. Morning Report splits rerun_statistics separately from behavioral_replay
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    try {
      ledger.saveEvidenceBundle(bundle);
      ledger.recordReplay(replay);
      ledger.saveReceipt(receipt);
    } finally {
      ledger.close();
    }
    const morning = await buildMorningReport({ stateDir });
    expect(morning.shiftSummary.counts.behavioralReplayCandidates).toBe(0);
    expect(morning.shiftSummary.counts.rerunStatisticsCandidates).toBe(1);
    const morningHtml = renderMorningReportHtml(morning, { mode: 'static' });
    expect(morningHtml).toContain('Rerun Statistics (1)');
    expect(morningHtml).toContain('Behavioral Replay (0)');
    expect(morningHtml).toContain('data-evidence-kind="rerun_statistics"');
    expect(morningHtml).not.toContain('>FAIL (Reproduced)<');
    expect(morningHtml).not.toContain('>PASS (Fixed)<');
  });
});

describe('Lane A: Scout ranking, additive test validation, diff policy, and end-to-end replay', () => {
  test('Scout ranks missing_public_test behavioral candidates into laneACandidates while preserving skip breakdown', () => {
    const repoDir = makeTempDir('nw-scout-lane-a-');
    fs.mkdirSync(path.join(repoDir, 'src', 'openapi'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'src', 'components'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'src', 'openapi', 'coverage.ts'),
      'export function getExpectedPathParameters(p: string) {\n  return [...p.matchAll(/\\{([^}]+)}/g)].map(m => m[1]).sort();\n}\n',
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'components', 'Panel.tsx'),
      'import React from "react";\nexport function Panel(x: string) { return parseInt(x, 10); }\n',
    );

    const rawIssues: SonarRawIssue[] = [
      {
        key: 'ISSUE_S8786',
        rule: 'typescript:S8786',
        severity: 'CRITICAL',
        component: 'proj:src/openapi/coverage.ts',
        project: 'proj',
        line: 2,
        message: 'Simplify super-linear regex',
        type: 'BUG',
        status: 'OPEN',
      },
      {
        key: 'ISSUE_S2871',
        rule: 'typescript:S2871',
        severity: 'MAJOR',
        component: 'proj:src/openapi/coverage.ts',
        project: 'proj',
        line: 2,
        message: 'Provide localeCompare comparator',
        type: 'CODE_SMELL',
        status: 'OPEN',
      },
      {
        key: 'ISSUE_S7773',
        rule: 'typescript:S7773',
        severity: 'MINOR',
        component: 'proj:src/components/Panel.tsx',
        project: 'proj',
        line: 2,
        message: 'Use Number.parseInt',
        type: 'CODE_SMELL',
        status: 'OPEN',
      },
    ];

    const report = rankAllSonarIssues({
      repoRoot: repoDir,
      hostUrl: 'https://sonarcloud.io',
      projectKey: 'proj',
      branch: 'main',
      analyzedBranchSha: '1'.repeat(40),
      rawIssues,
    });

    expect(report.eligibleCandidates).toHaveLength(0);
    expect(report.skipReasonBreakdown['missing_public_test']).toBe(3);
    expect(report.laneACandidates).toHaveLength(2);
    expect(report.laneACandidates![0]!.finding.workLane).toBe('lane_a_additive_test');
    expect(report.laneACandidates![0]!.finding.ruleId).toBe('typescript:S8786');
    expect(report.laneACandidates![1]!.finding.ruleId).toBe('typescript:S2871');
  });

  test('diff policy counts production lines (<=150) separately from additive test lines (<=300) and blocks pre-existing test edits', () => {
    const repoDir = makeTempDir('nw-diff-policy-');
    const stateDir = makeTempDir('nw-diff-policy-state-');
    fs.mkdirSync(path.join(repoDir, 'src', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules\n');
    fs.writeFileSync(path.join(repoDir, 'src', 'lib', 'alpha.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repoDir, 'src', 'lib', 'alpha.test.ts'), 'export const t = 1;\n');
    const baseCommit = initGitRepo(repoDir);

    const wt = prepareCleanLocalWorktree({
      repoRoot: repoDir,
      stateDir,
      runId: 'diff-policy-run',
      baseCommit,
      resetIfExists: true,
    });

    // 100 production lines + 180 additive test lines -> PASSES because counted separately!
    const prodLines = Array.from({ length: 100 }, (_, i) => `export const p${i} = ${i};`).join('\n');
    const addLines = Array.from({ length: 180 }, (_, i) => `// line ${i}`).join('\n');
    fs.writeFileSync(path.join(wt.worktreeDir, 'src', 'lib', 'alpha.ts'), `${prodLines}\n`);
    fs.writeFileSync(
      path.join(wt.worktreeDir, 'src', 'lib', 'alpha.extra.additive.test.ts'),
      `${addLines}\n`,
    );
    const scope = validateRepairScope({
      worktreeDir: wt.worktreeDir,
      baseCommit,
      targetFile: 'src/lib/alpha.ts',
      allowedAdditiveTestPath: 'src/lib/alpha.extra.additive.test.ts',
    });
    expect(scope.productionLines).toBeLessThanOrEqual(DIFF_POLICY_MAX_PRODUCTION_LINES);
    expect(scope.additiveTestLines).toBeLessThanOrEqual(DIFF_POLICY_MAX_ADDITIVE_TEST_LINES);
    expect(scope.productionLines + scope.additiveTestLines).toBeGreaterThan(150);

    // 155 production lines -> FAILS production 150-line cap
    const tooManyProd = Array.from({ length: 155 }, (_, i) => `export const q${i} = ${i};`).join('\n');
    fs.writeFileSync(path.join(wt.worktreeDir, 'src', 'lib', 'alpha.ts'), `${tooManyProd}\n`);
    expect(() =>
      validateRepairScope({
        worktreeDir: wt.worktreeDir,
        baseCommit,
        targetFile: 'src/lib/alpha.ts',
      }),
    ).toThrow(/exceeds diff policy/i);

    // Editing pre-existing test file -> FAILS fail-closed
    fs.writeFileSync(path.join(wt.worktreeDir, 'src', 'lib', 'alpha.ts'), 'export const a = 2;\n');
    fs.writeFileSync(path.join(wt.worktreeDir, 'src', 'lib', 'alpha.test.ts'), 'export const t = 2;\n');
    expect(() =>
      validateRepairScope({
        worktreeDir: wt.worktreeDir,
        baseCommit,
        targetFile: 'src/lib/alpha.ts',
      }),
    ).toThrow(/Protected or out-of-scope path/i);
  });

  test(
    'Lane A validates negative control + base assertion failure + V8 coverage, rejects bad tests, freezes outside worktree, and runs full behavioral_replay pipeline',
    async () => {
      const repoDir = makeTempDir('nw-lane-a-e2e-');
      const stateDir = makeTempDir('nw-lane-a-e2e-state-');
      fs.mkdirSync(path.join(repoDir, 'src', 'lib'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules\n');
      fs.writeFileSync(
        path.join(repoDir, 'package.json'),
        JSON.stringify({ name: 'lane-a-synth', version: '0.1.0', type: 'module' }),
      );
      fs.writeFileSync(
        path.join(repoDir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' },
        }),
      );
      fs.writeFileSync(
        path.join(repoDir, 'src', 'lib', 'sorter.ts'),
        'export function sortLabels(items: string[]): string[] {\n  return [...items].sort();\n}\n',
      );
      const baseCommit = initGitRepo(repoDir);
      linkNodeModules(repoDir);

      const finding: StaticFinding = {
        findingId: 'sonar_lanea_s2871_sorter',
        ruleId: 'typescript:S2871',
        severity: 'medium',
        file: 'src/lib/sorter.ts',
        symbol: 'sortLabels',
        line: 2,
        column: 0,
        title: 'Provide localeCompare comparator',
        summary: 'S2871 in sortLabels',
        evidenceSnippet: 'return [...items].sort();',
        rootCause: 'Bare .sort() uses ASCII code-unit order',
        expectedContract: 'Use .sort((a, b) => a.localeCompare(b))',
        fingerprint: 'typescript:S2871::src/lib/sorter.ts::sortLabels::2',
        source: 'sonarcloud',
        sonarLines: [2],
        workLane: 'lane_a_additive_test',
      };

      const registry = new ProcessTreeRegistry();
      expect(deriveProposedAdditiveTestPath(finding)).toContain('sorter.s2871-sortlabels.additive.test.ts');
      expect(buildAdditiveTestAuthoringPrompt(finding, 'src/lib/sorter.additive.test.ts')).toContain('NEVER import');

      // 1. Reject a test that reads source text
      const sourceReadTest = `import fs from 'node:fs';\nimport { test, expect } from 'vitest';\nimport { sortLabels } from './sorter';\ntest('[negative-control] x', () => { expect(sortLabels(['a'])).toEqual(['a']); });\ntest('[defect] y', () => { expect(fs.readFileSync('src/lib/sorter.ts', 'utf8')).not.toContain('.sort()'); });\n`;
      const badSourceVal = await validateAdditiveRegressionTest({
        repoRoot: repoDir,
        baseCommit,
        stateDir,
        finding,
        testSource: sourceReadTest,
        processRegistry: registry,
      });
      expect(badSourceVal.passed).toBe(false);
      expect(badSourceVal.sourceTextReadDetected).toBe(true);

      // 2. Reject a test that fails on an import error instead of an assertion
      const badImportTest = `import { test, expect } from 'vitest';\nimport { sortLabels } from './sorter';\nimport { missing } from './does-not-exist-xyz';\ntest('[negative-control] a', () => { expect(sortLabels(['a'])).toEqual(['a']); });\ntest('[defect] b', () => { expect(missing).toBe(1); });\n`;
      const badImportVal = await validateAdditiveRegressionTest({
        repoRoot: repoDir,
        baseCommit,
        stateDir,
        finding,
        testSource: badImportTest,
        processRegistry: registry,
      });
      expect(badImportVal.passed).toBe(false);
      expect(badImportVal.baseDefectFailureKind).toBe('import_error');

      // Refuses to freeze an unvalidated test
      expect(() =>
        freezeAdditiveEvidenceBundle({
          runId: 'should-fail',
          stateDir,
          worktreeRootDir: path.join(stateDir, 'worktrees'),
          analysis: {
            repoRoot: repoDir,
            baseCommit,
            analyzedAt: new Date().toISOString(),
            findings: [finding],
            selectedFinding: finding,
            publicTestCoverage: [],
            source: 'sonarcloud',
          },
          draft: {
            testSource: badImportTest,
            authoringMethod: 'human_authored',
            authorName: 'Nikhil',
            authoringSessionId: null,
            authoringCostUsd: 0,
            expectedBehaviorSources: ['consumer_contract'],
            expectedBehaviorRationale: 'test',
            independentBehaviorSource: {
              kind: 'consumer_contract',
              reference: 'src/ui/List.tsx:10',
              statement: 'UI consumer requires localeCompare alphabetical label order.',
            },
            proposedPrTestPath: 'src/lib/sorter.bad.additive.test.ts',
          },
          validation: badImportVal,
        }),
      ).toThrow(/Refusing to freeze unvalidated/);

      // 3a. Without a recorded independent source, S2871 MUST downgrade to static_recheck (honest outcome)
      const validTest = `import { describe, expect, test } from 'vitest';
import { sortLabels } from './sorter';

describe('sortLabels (typescript:S2871) additive regression', () => {
  test('[negative-control] preserves lowercase alphabetical order', () => {
    expect(sortLabels(['charlie', 'alpha', 'beta'])).toEqual(['alpha', 'beta', 'charlie']);
  });

  test('[defect] sorts mixed-case labels alphabetically via localeCompare rather than ASCII order', () => {
    expect(sortLabels(['Beta', 'alpha'])).toEqual(['alpha', 'Beta']);
  });
});
`;
      const analysis: AnalysisResult = {
        repoRoot: repoDir,
        baseCommit,
        analyzedAt: new Date().toISOString(),
        findings: [finding],
        selectedFinding: finding,
        publicTestCoverage: [],
        source: 'sonarcloud',
      };

      const downgradedSummary = await runNightwatchPipeline({
        repoRoot: repoDir,
        stateDir: makeTempDir('nw-s2871-downgrade-state-'),
        runId: 'lane-a-s2871-downgraded',
        repairDriver: 'deterministic_test_patch',
        publishMode: 'local',
        preselectedAnalysis: analysis,
        laneAAuthoredTest: {
          testSource: validTest,
          authoringMethod: 'human_authored',
          authorName: 'Nikhil',
          expectedBehaviorSources: ['sonar_rule_semantics', 'type_contract', 'base_non_defect_behavior'],
          expectedBehaviorRationale: 'Sonar S2871 rule message only.',
        },
      });
      expect(downgradedSummary.status).toBe('succeeded');
      expect(downgradedSummary.evidence?.evidenceKind).toBe('static_recheck');
      expect(downgradedSummary.receipt?.evidenceKind).toBe('static_recheck');
      expect(downgradedSummary.replay?.protectedTestsAudit.additiveTestFiles).toHaveLength(0);
      expect(downgradedSummary.evidence?.minimization?.notApplicableReason).toContain('ordering/formatting preference');

      // 3b. With a recorded independent consumer_contract source + named human author, S2871 qualifies as behavioral_replay
      const summary = await runNightwatchPipeline({
        repoRoot: repoDir,
        stateDir,
        runId: 'lane-a-synth-run',
        repairDriver: 'deterministic_test_patch',
        publishMode: 'local',
        preselectedAnalysis: analysis,
        laneAAuthoredTest: {
          testSource: validTest,
          authoringMethod: 'human_authored',
          authorName: 'Nikhil',
          expectedBehaviorSources: ['consumer_contract', 'base_non_defect_behavior'],
          expectedBehaviorRationale: 'UI consumer requires localeCompare alphabetical label order.',
          independentBehaviorSource: {
            kind: 'consumer_contract',
            reference: 'src/ui/LabelList.tsx:18',
            statement: 'Consumer dropdown renders sorted labels using localeCompare alphabetical order.',
          },
        },
      });

      expect(summary.status).toBe('succeeded');
      expect(summary.evidence?.evidenceKind).toBe('behavioral_replay');
      expect(summary.evidence?.additiveTestProvenance?.validation.passed).toBe(true);
      expect(summary.evidence?.additiveTestProvenance?.validation.negativeControlPassed).toBe(true);
      expect(summary.evidence?.additiveTestProvenance?.validation.baseDefectFailureKind).toBe('assertion');
      expect(summary.evidence?.additiveTestProvenance?.validation.coverageConfirmed).toBe(true);
      expect(summary.evidence?.additiveTestProvenance?.authorName).toBe('Nikhil');
      expect(summary.evidence?.additiveTestProvenance?.commitToPr).toBe(true);
      expect(summary.replay?.differentialVerdict).toBe('fixed');
      expect(summary.replay?.protectedTestsAudit.passed).toBe(true);
      expect(summary.replay?.protectedTestsAudit.additiveTestFiles).toHaveLength(1);
      expect(summary.receipt?.evidenceKind).toBe('behavioral_replay');
      expect(summary.receipt?.isFixtureRepair).toBe(true);

      const morning = await buildMorningReport({ stateDir });
      expect(morning.decisionQueue).toHaveLength(1);
      expect(morning.decisionQueue[0]!.additiveTestProvenance?.authoringMethod).toBe('human_authored');
      expect(morning.decisionQueue[0]!.additiveTestProvenance?.authorName).toBe('Nikhil');
      const html = renderMorningReportHtml(morning, { mode: 'static' });
      expect(html).toContain('Lane A — Additive Regression Test Provenance');
      expect(html).toContain('Nikhil');
      expect(html).toContain('Fixture Smoke Only');
      expect(html).toContain('consumer_contract');

      // 4. Rule-generic S8786 template runs as frozen controller evidence only (commitToPr=false -> 0 timing test in PR diff)
      const s8786Repo = makeTempDir('nw-lane-a-s8786-repo-');
      const s8786State = makeTempDir('nw-lane-a-s8786-state-');
      fs.mkdirSync(path.join(s8786Repo, 'src', 'lib'), { recursive: true });
      fs.writeFileSync(path.join(s8786Repo, '.gitignore'), 'node_modules\n');
      fs.writeFileSync(
        path.join(s8786Repo, 'package.json'),
        JSON.stringify({ name: 'lane-a-s8786', version: '0.1.0', type: 'module' }),
      );
      fs.writeFileSync(
        path.join(s8786Repo, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' },
        }),
      );
      fs.writeFileSync(
        path.join(s8786Repo, 'src', 'lib', 'slash.ts'),
        'export function stripTrailingSlash(value: string) {\n  return value.replace(/\\/+$/, \'\');\n}\n',
      );
      const s8786Base = initGitRepo(s8786Repo);
      linkNodeModules(s8786Repo);

      const s8786Finding: StaticFinding = {
        findingId: 'sonar_lanea_s8786_slash',
        ruleId: 'typescript:S8786',
        severity: 'medium',
        file: 'src/lib/slash.ts',
        symbol: 'stripTrailingSlash',
        line: 2,
        column: 0,
        title: 'Simplify super-linear regex',
        summary: 'S8786',
        evidenceSnippet: "value.replace(/\\/+$/, '')",
        rootCause: 'quadratic backtracking',
        expectedContract: 'linear scan',
        fingerprint: 'typescript:S8786::src/lib/slash.ts::stripTrailingSlash::2',
        source: 'sonarcloud',
        sonarLines: [2],
        workLane: 'lane_a_additive_test',
      };

      const s8786Summary = await runNightwatchPipeline({
        repoRoot: s8786Repo,
        stateDir: s8786State,
        runId: 'lane-a-s8786-template-run',
        repairDriver: 'deterministic_test_patch',
        publishMode: 'local',
        preselectedAnalysis: {
          repoRoot: s8786Repo,
          baseCommit: s8786Base,
          analyzedAt: new Date().toISOString(),
          findings: [s8786Finding],
          selectedFinding: s8786Finding,
          publicTestCoverage: [],
          source: 'sonarcloud',
        },
      });
      expect(s8786Summary.status).toBe('succeeded');
      expect(s8786Summary.evidence?.evidenceKind).toBe('behavioral_replay');
      expect(s8786Summary.evidence?.additiveTestProvenance?.authoringMethod).toBe('template_generated');
      expect(s8786Summary.evidence?.additiveTestProvenance?.templateId).toBe(S8786_TEMPLATE_ID);
      expect(s8786Summary.evidence?.additiveTestProvenance?.templateVersion).toBe(S8786_TEMPLATE_VERSION);
      expect(s8786Summary.evidence?.additiveTestProvenance?.commitToPr).toBe(false);
      // Zero timing test committed into PR diff!
      expect(s8786Summary.replay?.protectedTestsAudit.additiveTestFiles).toHaveLength(0);
      expect(s8786Summary.prCandidate?.bodyMarkdown).toContain('None committed');
      expect(s8786Summary.prCandidate?.bodyMarkdown).toContain(S8786_TEMPLATE_ID);
      const s8786Morning = await buildMorningReport({ stateDir: s8786State });
      const s8786Html = renderMorningReportHtml(s8786Morning, { mode: 'static' });
      expect(s8786Html).toContain('template_generated');
      expect(s8786Html).toContain(S8786_TEMPLATE_ID);
      expect(s8786Html).toContain('frozen controller evidence only');
    },
    180_000,
  );
});

describe('Lane B: Flaky detection, statistical rule, diagnosis-only enforcement, and multi-lane shift', () => {
  test('classifyFlakyCounts enforces stated rule (>=2 failures and >=2 passes) and Wilson CI', () => {
    expect(classifyFlakyCounts(20, 0)).toBe('consistently_passing');
    expect(classifyFlakyCounts(0, 20)).toBe('consistently_failing');
    expect(classifyFlakyCounts(19, 1)).toBe('inconclusive');
    expect(classifyFlakyCounts(1, 19)).toBe('inconclusive');
    expect(classifyFlakyCounts(18, 2)).toBe('flaky');
    expect(classifyFlakyCounts(10, 10)).toBe('flaky');
    const [lo, hi] = computeWilsonCi95(4, 20);
    expect(lo).toBeGreaterThan(0.05);
    expect(hi).toBeLessThan(0.45);
  });

  test('detectFlakySuite and diagnoseFlakySuite classify existing_test_file root cause as diagnosis-only (no code PR)', async () => {
    const repoDir = makeTempDir('nw-lane-b-diag-');
    const stateDir = makeTempDir('nw-lane-b-diag-state-');
    fs.mkdirSync(path.join(repoDir, 'src', 'tracker'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules\n');
    fs.writeFileSync(
      path.join(repoDir, 'src', 'tracker', 'index.ts'),
      '(window => { document.addEventListener("click", () => {}); })(window);\n',
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'tracker', 'index.test.ts'),
      '// Trackers from earlier tests are still listening\nObject.defineProperties(document, {});\nvi.resetModules();\nawait new Promise(r => setTimeout(r, 20));\n',
    );
    const baseCommit = initGitRepo(repoDir);

    let callIdx = 0;
    const registry = new ProcessTreeRegistry();
    const detection = await detectFlakySuite({
      repoRoot: repoDir,
      baseCommit,
      suiteFile: 'src/tracker/index.test.ts',
      runs: 10,
      tzVariants: ['Asia/Kolkata'],
      processRegistry: registry,
      trialRunner: async (opts) => {
        callIdx += 1;
        const passed = opts.tz !== 'UTC' ? true : callIdx % 3 !== 0;
        return {
          tz: opts.tz,
          shuffleSeed: opts.shuffleSeed ?? null,
          passed,
          exitCode: passed ? 0 : 1,
          durationMs: 100,
          failingTests: passed ? [] : ['holds tracked link clicks'],
          failingAssertions: passed ? [] : ['AssertionError: expected false to be true'],
          errorExcerpt: passed ? null : 'AssertionError: expected false to be true',
        };
      },
    });
    expect(detection.classification).toBe('flaky');
    expect(detection.failedRuns).toBe(3);
    expect(detection.passedRuns).toBe(7);

    const diagnosis = await diagnoseFlakySuite({
      repoRoot: repoDir,
      detection,
      processRegistry: registry,
      trialRunner: async (opts) => ({
        tz: opts.tz,
        shuffleSeed: opts.shuffleSeed ?? null,
        passed: opts.shuffleSeed === 101,
        exitCode: opts.shuffleSeed === 101 ? 0 : 1,
        durationMs: 90,
        failingTests: opts.shuffleSeed === 101 ? [] : ['holds tracked link clicks'],
        failingAssertions: opts.shuffleSeed === 101 ? [] : ['AssertionError: order dependent'],
        errorExcerpt: null,
      }),
    });
    expect(diagnosis.rootCauseLocation).toBe('existing_test_file');
    expect(diagnosis.repairEligible).toBe(false);
    expect(diagnosis.recommendedAction).toBe('diagnosis_only_human_review');
    expect(diagnosis.orderDependenceObserved).toBe(true);
    expect(diagnosis.sharedStateSignals.length).toBeGreaterThan(0);

    const finding = buildFlakyTestFinding(detection, diagnosis);
    expect(buildRepairPrompt({ repoRoot: repoDir, baseCommit, analyzedAt: '', findings: [finding], selectedFinding: finding, publicTestCoverage: [] }, 1, null)).toContain('DO NOT modify or delete ANY pre-existing test file');
    const md = renderFlakyDiagnosisMarkdown(
      detection,
      diagnosis,
      buildRerunStatisticsEvidence({
        detection,
        diagnosis,
        candidateRuns: 0,
        candidateFailures: 0,
        diagnosisOnly: true,
      }),
    );
    expect(md).toContain('rerun_statistics');
    expect(md).toContain('diagnosis-only');

    // Running pipeline for diagnosis-only Lane B creates 0 PRs and saves FlakyDiagnosisRecord
    const summary = await runNightwatchPipeline({
      repoRoot: repoDir,
      stateDir,
      runId: 'lane-b-diag-only',
      publishMode: 'local',
      preselectedAnalysis: {
        repoRoot: repoDir,
        baseCommit,
        analyzedAt: new Date().toISOString(),
        findings: [finding],
        selectedFinding: finding,
        publicTestCoverage: [],
        source: 'local_static',
      },
    });
    expect(summary.status).toBe('succeeded');
    expect(summary.prCandidate).toBeUndefined();
    expect(summary.evidence?.evidenceKind).toBe('rerun_statistics');

    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    try {
      expect(ledger.listPrCandidates()).toHaveLength(0);
      expect(ledger.listFlakyDiagnoses()).toHaveLength(1);
      expect(ledger.listFlakyDiagnoses()[0]!.diagnosisOnly).toBe(true);
    } finally {
      ledger.close();
    }

    const morning = await buildMorningReport({ stateDir });
    expect(morning.flakyDiagnoses).toHaveLength(1);
    const html = renderMorningReportHtml(morning, { mode: 'static' });
    expect(html).toContain('Lane B — Flaky Test Diagnoses');
    expect(html).toContain('Diagnosis Only');
    expect(html).toContain('No Code PR');

    // Candidate rerun verification helper
    const candVerify = await verifyCandidateFlakyReruns({
      worktreeDir: repoDir,
      detection,
      diagnosis,
      candidateRuns: 10,
      processRegistry: registry,
      trialRunner: async (opts) => ({
        tz: opts.tz,
        shuffleSeed: null,
        passed: true,
        exitCode: 0,
        durationMs: 50,
        failingTests: [],
        failingAssertions: [],
        errorExcerpt: null,
      }),
    });
    expect(candVerify.passed).toBe(true);
    expect(candVerify.stats.candidateRuns).toBe(10);
    expect(candVerify.stats.candidateFailures).toBe(0);
    expect(candVerify.stats.evidenceKind).toBe('rerun_statistics');
  });

  test('runOvernightShift interleaves Sonar, Lane A, and Lane B under shared pacing and spend controls', async () => {
    const repoDir = makeTempDir('nw-3lane-shift-');
    const stateDir = makeTempDir('nw-3lane-shift-state-');
    fs.mkdirSync(path.join(repoDir, 'src', 'tracker'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'tracker', 'index.test.ts'), 'test("ok", () => {});\n');
    const baseCommit = initGitRepo(repoDir);

    const dispatchedLanes: string[] = [];
    const makeCandidate = (id: string, lane: 'sonar_public_test' | 'lane_a_additive_test') => ({
      finding: {
        findingId: id,
        ruleId: 'typescript:S8786',
        severity: 'medium' as const,
        file: lane === 'lane_a_additive_test' ? 'src/openapi/coverage.ts' : 'src/lib/share.ts',
        symbol: lane === 'lane_a_additive_test' ? 'getExpectedPathParameters' : id,
        line: 10,
        column: 0,
        title: `Finding ${id}`,
        summary: id,
        evidenceSnippet: '',
        rootCause: '',
        expectedContract: '',
        fingerprint: `fp::${id}`,
        source: 'sonarcloud' as const,
        workLane: lane,
      },
      issueCount: 1,
      score: 100,
      scoreBreakdown: 'rule=80',
      publicTestFile: lane === 'lane_a_additive_test' ? '' : 'src/lib/share.test.ts',
    });

    const mockReport: SonarFullRankingReport = {
      hostUrl: 'https://sonarcloud.io',
      projectKey: 'proj',
      branch: 'main',
      analyzedBranchSha: baseCommit,
      fetchedAt: new Date().toISOString(),
      totalOpenIssues: 2,
      replayableIssuesCount: 1,
      skippedIssuesCount: 1,
      skipReasonBreakdown: { missing_public_test: 1 },
      rejected: {
        securityOrHotspot: 0,
        sensitiveFile: 0,
        nonSourceOrScript: 0,
        unsupportedRule: 0,
        missingPublicTest: 1,
      },
      eligibleCandidates: [makeCandidate('sonar_1', 'sonar_public_test')],
      laneACandidates: [makeCandidate('lane_a_1', 'lane_a_additive_test')],
      selectedCandidate: makeCandidate('sonar_1', 'sonar_public_test'),
      rankedIssues: [],
    };

    const res = await runOvernightShift({
      repoRoot: repoDir,
      stateDir,
      duration: '1h',
      budgetUsd: 5,
      perSessionCapUsd: 0.35,
      publishMode: 'local',
      lanes: ['sonar_public_test', 'lane_a_additive_test', 'lane_b_flaky_test'],
      laneSchedule: 'interleaved',
      flakySuites: ['src/tracker/index.test.ts'],
      flakyRuns: 4,
      installSignalHandlers: false,
      scoutLoader: async () => mockReport,
      flakyDetector: async (opts) => ({
        suiteFile: opts.suiteFile,
        repoRoot: opts.repoRoot,
        baseCommit: opts.baseCommit,
        tz: 'UTC',
        tzVariantsChecked: [],
        runs: 4,
        passedRuns: 4,
        failedRuns: 0,
        flakeRate: 0,
        wilsonCi95: [0, 0.4899],
        classification: 'consistently_passing',
        statisticalRule: DEFAULT_FLAKY_STATISTICAL_RULE,
        failingTestNames: [],
        failingAssertions: [],
        meanDurationMs: 50,
        minDurationMs: 40,
        maxDurationMs: 60,
        trials: [],
        tzVariantResults: [],
        detectedAt: new Date().toISOString(),
      }),
      flakyDiagnoser: async ({ detection }) => {
        dispatchedLanes.push('lane_b_flaky_test');
        return {
          suiteFile: detection.suiteFile,
          classification: 'consistently_passing',
          rootCauseLocation: 'unknown',
          repairEligible: false,
          targetSourceFiles: [],
          failingAssertions: [],
          sharedStateSignals: [],
          timerSignals: [],
          orderDependenceChecked: true,
          orderDependenceObserved: false,
          orderDependenceDetail: '0/2 failed',
          environmentDependenceDetail: 'passed',
          summary: 'Passed 4/4.',
          recommendedAction: 'no_action',
          diagnosedAt: new Date().toISOString(),
        };
      },
      pipelineRunner: async (cfg) => {
        const lane = cfg.preselectedAnalysis?.selectedFinding.workLane ?? 'sonar_public_test';
        dispatchedLanes.push(lane);
        return {
          runId: cfg.runId ?? 'r',
          omegaRunId: 'om',
          status: 'succeeded',
          resumedFromStage: null,
          completedStages: ['analyzed', 'report_rendered'],
          analysis: cfg.preselectedAnalysis,
        };
      },
    });

    expect(res.shift.status).toBe('stopped_queue_exhausted');
    expect(dispatchedLanes).toEqual(['sonar_public_test', 'lane_a_additive_test', 'lane_b_flaky_test']);
    expect(fs.existsSync(res.morningReportHtmlPath)).toBe(true);
    // Non-exported / finding-specific entry is gone -> generateRuleGenericAdditiveTest returns null
    expect(generateRuleGenericAdditiveTest(repoDir, mockReport.laneACandidates![0]!.finding)).toBeNull();
  });

  test('covers generateRuleGenericAdditiveTest, authorAdditiveTestWithTirion stub, real runSingleIsolatedSuiteTrial, and diagnosis root-cause branches', async () => {
    const repoDir = makeTempDir('nw-cov-lanes-');
    const stateDir = makeTempDir('nw-cov-lanes-state-');
    fs.mkdirSync(path.join(repoDir, 'src', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'src', 'openapi'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules\n');
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'cov-lanes', version: '0.1.0', type: 'module' }),
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'lib', 're.ts'),
      'export function stripSlashes(s: string) { return s.replace(/\\/+$/, ""); }\n',
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'lib', 'ok.test.ts'),
      "import { expect, test } from 'vitest';\ntest('passes cleanly', () => { expect(1 + 1).toBe(2); });\n",
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'lib', 'tz-fixture.test.ts'),
      "const d = new Date(2026, 0, 1);\ntest('tz', () => expect(d).toBeDefined());\n",
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'lib', 'leaky.ts'),
      'export function start() { setTimeout(() => {}, 50); }\n',
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'lib', 'leaky.test.ts'),
      "import { start } from './leaky';\ntest('runs', () => { start(); });\n",
    );
    const baseCommit = initGitRepo(repoDir);
    linkNodeModules(repoDir);

    // 1. generateRuleGenericAdditiveTest returns template_generated for exported string fn, null for finding-specific S2871
    const genericS8786Finding: StaticFinding = {
      findingId: 'f_re',
      ruleId: 'typescript:S8786',
      severity: 'medium',
      file: 'src/lib/re.ts',
      symbol: 'stripSlashes',
      line: 1,
      column: 0,
      title: 'S8786',
      summary: 'S8786',
      evidenceSnippet: '/\\/+$/',
      rootCause: 'backtracking',
      expectedContract: 'linear',
      fingerprint: 'typescript:S8786::src/lib/re.ts::stripSlashes::1',
      sonarLines: [1],
      workLane: 'lane_a_additive_test',
    };
    const draftRe = generateRuleGenericAdditiveTest(repoDir, genericS8786Finding);
    expect(draftRe?.authoringMethod).toBe('template_generated');
    expect(draftRe?.templateId).toBe(S8786_TEMPLATE_ID);
    expect(draftRe?.templateVersion).toBe(S8786_TEMPLATE_VERSION);
    expect(draftRe?.commitToPr).toBe(false);
    expect(draftRe?.testSource).toContain('stripSlashes');

    // Former hard-coded S2871 coverage entry must return null
    const s2871CovDraft = generateRuleGenericAdditiveTest(repoDir, {
      ...genericS8786Finding,
      ruleId: 'typescript:S2871',
      file: 'src/openapi/coverage.ts',
      symbol: 'analyzeContractCoverage',
    });
    expect(s2871CovDraft).toBeNull();

    // 2. authorAdditiveTestWithTirion using a zero-spend local Node stub script
    const stubDir = makeTempDir('nw-tirion-stub-');
    const stubScript = path.join(stubDir, 'stub-tirion.mjs');
    fs.writeFileSync(
      stubScript,
      `import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const cwd = args[args.indexOf('-C') + 1];
const rf = args[args.indexOf('--result-file') + 1];
const target = path.join(cwd, 'src/lib/re.s8786-stripslashes.additive.test.ts');
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, "import { test, expect } from 'vitest';\\nimport { stripSlashes } from './re';\\ntest('[negative-control] ok', () => expect(stripSlashes('a/')).toBe('a'));\\n", 'utf8');
fs.writeFileSync(rf, JSON.stringify({ session_id: 'stub_lane_a_1', exit_code: 0, sandbox_degraded: false, approval_bypass: false, usage: { session: { input_tokens: 10, output_tokens: 10, estimated_usd_micros: 5000 } } }));
`,
      'utf8',
    );

    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    const registry = new ProcessTreeRegistry();
    try {
      const authored = await authorAdditiveTestWithTirion({
        runId: 'cov-auth-1',
        repoRoot: repoDir,
        baseCommit,
        stateDir,
        finding: genericS8786Finding,
        ledger,
        processRegistry: registry,
        perSessionCapUsd: 0.35,
        shiftBudgetCapUsd: 5.0,
        tirionProviderProfile: 'claude_code',
        tirionModel: 'stub',
        commandOverride: { file: process.execPath, prefixArgs: [stubScript] },
      });
      expect(authored).not.toBeNull();
      expect(authored!.authoringMethod).toBe('tirion_authored');
      expect(authored!.authoringSessionId).toBe('stub_lane_a_1');
      expect(authored!.authoringCostUsd).toBeCloseTo(0.005, 4);
      expect(authored!.commitToPr).toBe(true);
    } finally {
      ledger.close();
    }

    // 3. Real runSingleIsolatedSuiteTrial against synthetic Vitest test
    const trial = await runSingleIsolatedSuiteTrial({
      repoRoot: repoDir,
      suiteFile: 'src/lib/ok.test.ts',
      tz: 'UTC',
      shuffleSeed: 101,
      processRegistry: registry,
    });
    expect(trial.passed).toBe(true);
    expect(trial.exitCode).toBe(0);

    // 4. Diagnosis root-cause branches: TZ fixture in existing_test_file, source_code timer, and order-dependent consistently_passing
    const tzDiag = await diagnoseFlakySuite({
      repoRoot: repoDir,
      detection: {
        suiteFile: 'src/lib/tz-fixture.test.ts',
        repoRoot: repoDir,
        baseCommit,
        tz: 'UTC',
        tzVariantsChecked: ['Asia/Kolkata'],
        runs: 5,
        passedRuns: 5,
        failedRuns: 0,
        flakeRate: 0,
        wilsonCi95: [0, 0.4345],
        classification: 'consistently_passing',
        statisticalRule: DEFAULT_FLAKY_STATISTICAL_RULE,
        failingTestNames: [],
        failingAssertions: [],
        meanDurationMs: 50,
        minDurationMs: 40,
        maxDurationMs: 60,
        trials: [],
        tzVariantResults: [
          { tz: 'Asia/Kolkata', passed: false, exitCode: 1, durationMs: 50, failingTests: ['tz'], failingAssertions: ['AssertionError'] },
        ],
        detectedAt: new Date().toISOString(),
      },
      processRegistry: registry,
      runOrderDependenceCheck: false,
    });
    expect(tzDiag.rootCauseLocation).toBe('existing_test_file');
    expect(tzDiag.repairEligible).toBe(false);
    expect(tzDiag.recommendedAction).toBe('diagnosis_only_human_review');

    const sourceTimerDiag = await diagnoseFlakySuite({
      repoRoot: repoDir,
      detection: {
        suiteFile: 'src/lib/leaky.test.ts',
        repoRoot: repoDir,
        baseCommit,
        tz: 'UTC',
        tzVariantsChecked: [],
        runs: 10,
        passedRuns: 7,
        failedRuns: 3,
        flakeRate: 0.3,
        wilsonCi95: computeWilsonCi95(3, 10),
        classification: 'flaky',
        statisticalRule: DEFAULT_FLAKY_STATISTICAL_RULE,
        failingTestNames: ['runs'],
        failingAssertions: ['AssertionError: timer race'],
        meanDurationMs: 50,
        minDurationMs: 40,
        maxDurationMs: 60,
        trials: [],
        tzVariantResults: [],
        detectedAt: new Date().toISOString(),
      },
      processRegistry: registry,
      runOrderDependenceCheck: false,
    });
    expect(sourceTimerDiag.rootCauseLocation).toBe('source_code');
    expect(sourceTimerDiag.repairEligible).toBe(true);
    expect(sourceTimerDiag.recommendedAction).toBe('tirion_repair');

    // 5. Differential replay for rerun_statistics on real git commits (passes M/M on head)
    const flakyFinding = buildFlakyTestFinding(
      {
        suiteFile: 'src/lib/ok.test.ts',
        repoRoot: repoDir,
        baseCommit,
        tz: 'UTC',
        tzVariantsChecked: [],
        runs: 10,
        passedRuns: 7,
        failedRuns: 3,
        flakeRate: 0.3,
        wilsonCi95: computeWilsonCi95(3, 10),
        classification: 'flaky',
        statisticalRule: DEFAULT_FLAKY_STATISTICAL_RULE,
        failingTestNames: ['passes cleanly'],
        failingAssertions: ['AssertionError'],
        meanDurationMs: 50,
        minDurationMs: 40,
        maxDurationMs: 60,
        trials: [],
        tzVariantResults: [],
        detectedAt: new Date().toISOString(),
      },
      {
        ...sourceTimerDiag,
        suiteFile: 'src/lib/ok.test.ts',
        targetSourceFiles: ['src/lib/re.ts'],
      },
    );
    const flakyBundle = freezeFlakyEvidenceBundle({
      runId: 'cov-flaky-rpl',
      stateDir,
      worktreeRootDir: path.join(stateDir, 'worktrees'),
      analysis: {
        repoRoot: repoDir,
        baseCommit,
        analyzedAt: new Date().toISOString(),
        findings: [flakyFinding],
        selectedFinding: flakyFinding,
        publicTestCoverage: [],
        source: 'local_static',
      },
      detection: flakyFinding.flakyDetection!,
      diagnosis: flakyFinding.flakyDiagnosis!,
      candidateRuns: 2,
    });
    const replayRes = await runDifferentialReplay({
      runId: 'cov-flaky-rpl',
      mirrorDir: path.join(stateDir, 'mirror.git'),
      repoRoot: repoDir,
      stateDir,
      baseCommit,
      headCommit: baseCommit,
      evidence: flakyBundle,
      protectedTestsAudit: {
        passed: true,
        preExistingCount: 1,
        modifiedFiles: [],
        deletedFiles: [],
        additiveTestFiles: [],
        snapshotDigest: 'a'.repeat(64),
      },
      publicTestFiles: ['src/lib/ok.test.ts'],
      processRegistry: registry,
    });
    expect(replayRes.evidenceKind).toBe('rerun_statistics');
    expect(replayRes.differentialVerdict).toBe('fixed');
    expect(replayRes.rerunStatistics?.candidateRuns).toBe(2);
    expect(replayRes.rerunStatistics?.candidateFailures).toBe(0);
  }, 120_000);
});
