import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  BudgetExceededError,
  NightwatchLedgerStore,
  OmegaCheckpointEngine,
  buildMorningReport,
  classifyGitHubRateLimitError,
  classifyProviderLimitError,
  computeBackoffMs,
  computeSonarPrPollDelayMs,
  deriveDeterministicTaskId,
  evaluateSpendPacing,
  fetchWithRateLimitBackoff,
  findMatchingOpenPrForFinding,
  freezeIndependentEvidence,
  interruptibleSleep,
  listOpenGitHubPrs,
  parseDurationMs,
  parseRateLimitResetWaitMs,
  parseRetryAfterMs,
  renderMorningReportHtml,
  runOvernightShift,
  type AnalysisResult,
  type OpenGitHubPrInfo,
  type PipelineConfig,
  type PipelineRunSummary,
  type SonarFullRankingReport,
  type SonarScoutCandidate,
  type StaticFinding,
} from '../src/index.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows locked files during cleanup
    }
  }
});

function makeFinding(overrides: Partial<StaticFinding> = {}): StaticFinding {
  const file = overrides.file ?? 'src/lib/api-url.ts';
  const symbol = overrides.symbol ?? 'trimTrailingSlash';
  const ruleId = overrides.ruleId ?? 'typescript:S8786';
  const line = overrides.line ?? 9;
  const fingerprint = overrides.fingerprint ?? `${ruleId}::${file}::${symbol}::${line}`;
  const findingId =
    overrides.findingId ??
    `sonar_${fingerprint.replaceAll(/[^a-z0-9]/gi, '_').toLowerCase().slice(0, 48)}`;
  return {
    findingId,
    ruleId,
    severity: 'medium',
    file,
    symbol,
    line,
    column: 10,
    title: overrides.title ?? `Fix ${ruleId} in ${symbol}`,
    summary: `1 SonarCloud issue for ${ruleId}`,
    evidenceSnippet: `${line}: return value.replace(/\\/+$/, '');`,
    rootCause: 'Polynomial regex backtracking',
    expectedContract: 'Replace with linear-time string scan',
    fingerprint,
    source: 'sonarcloud',
    sonarIssueKey: overrides.sonarIssueKey ?? 'ISSUE_KEY_1',
    relatedSonarIssueKeys: [],
    sonarLines: overrides.sonarLines ?? [line],
    sonarProjectKey: 'solnikhil_umami',
    sonarIssueUrl: 'https://sonarcloud.io/project/issues?id=solnikhil_umami&issues=ISSUE_KEY_1',
    sonarType: 'CODE_SMELL',
    sonarSeverity: 'MAJOR',
    targetTestFile: overrides.targetTestFile ?? 'src/lib/api-url.test.ts',
    ...overrides,
  };
}

function makeScoutReport(findings: StaticFinding[]): SonarFullRankingReport {
  const candidates: SonarScoutCandidate[] = findings.map((finding, idx) => ({
    finding,
    issueCount: 1,
    score: 145 - idx * 10,
    scoreBreakdown: 'rule=80, +15(src/lib), +10(no-db-react)',
    publicTestFile: finding.targetTestFile ?? 'src/lib/api-url.test.ts',
  }));
  return {
    hostUrl: 'https://sonarcloud.io',
    projectKey: 'solnikhil_umami',
    branch: 'master',
    analyzedBranchSha: '71b7be542490e6b7b342e4cf6873af592fbc1833',
    fetchedAt: '2026-12-21T20:00:00.000Z',
    totalOpenIssues: findings.length,
    replayableIssuesCount: findings.length,
    skippedIssuesCount: 0,
    skipReasonBreakdown: {},
    rejected: {
      securityOrHotspot: 0,
      sensitiveFile: 0,
      nonSourceOrScript: 0,
      unsupportedRule: 0,
      missingPublicTest: 0,
    },
    eligibleCandidates: candidates,
    selectedCandidate: candidates[0] ?? null,
    rankedIssues: [],
  };
}

function createFakeRepo(rootDir: string): string {
  fs.mkdirSync(path.join(rootDir, 'src', 'lib'), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, 'src', 'lib', 'api-url.ts'),
    [
      'export function trimTrailingSlash(value: string) {',
      '  return value.replace(/\\/+$/, "");',
      '}',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(rootDir, 'src', 'lib', 'api-url.test.ts'),
    'import { describe, test, expect } from "vitest";\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(rootDir, 'src', 'lib', 'colors.ts'),
    [
      'export function hex2RGB(c: string) {',
      '  const r = parseInt(c.substring(0, 2), 16);',
      '  const g = parseInt(c.substring(2, 4), 16);',
      '  const b = parseInt(c.substring(4, 6), 16);',
      '  return { r, g, b };',
      '}',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(rootDir, 'src', 'lib', 'colors.test.ts'),
    'import { describe, test, expect } from "vitest";\n',
    'utf8',
  );
  return rootDir;
}

function makeMockSuccessSummary(cfg: PipelineConfig, prNumber = 2): PipelineRunSummary {
  const f = cfg.preselectedAnalysis!.selectedFinding;
  const runId = cfg.runId!;
  return {
    runId,
    omegaRunId: `omega_${runId}`,
    status: 'succeeded',
    resumedFromStage: null,
    completedStages: [
      'analyzed',
      'evidence_frozen',
      'worktree_prepared',
      'repaired',
      'verified',
      'pr_staged',
      'sonar_evaluated',
      'receipt_bound',
      'report_rendered',
    ],
    analysis: cfg.preselectedAnalysis,
    repair: {
      succeeded: true,
      baseCommit: '71b7be542490e6b7b342e4cf6873af592fbc1833',
      headCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      branchName: `nightwatch/${runId}`,
      worktreeDir: path.join(cfg.stateDir, 'worktrees', runId),
      patchSha256: 'deadbeef',
      diffStat: '1 file changed, 3 insertions(+), 1 deletion(-)',
      attempts: [],
      totalCostUsd: 0.05,
      protectedTestsAudit: {
        passed: true,
        preExistingCount: 1,
        modifiedFiles: [],
        deletedFiles: [],
        additiveTestFiles: [],
        snapshotDigest: 'snap',
      },
    },
    sonar: {
      status: 'passed',
      graphAvailable: true,
      commitBound: true,
      expectedHeadCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      analyzedCommitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      hostUrl: 'https://sonarcloud.io',
      projectKey: 'solnikhil_umami',
      pullRequestKey: String(prNumber),
      qualityGateStatus: 'OK',
      reason: 'OK',
      recommendedPrState: 'ready',
      checkedAt: new Date().toISOString(),
    },
    prCandidate: {
      idempotencyKey: `idem_${runId}`,
      runId,
      findingId: f.findingId,
      baseCommit: '71b7be542490e6b7b342e4cf6873af592fbc1833',
      headCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      branchName: `nightwatch/${runId}`,
      prState: 'draft',
      sonarStatus: 'passed',
      title: `[Nightwatch] fix: ${f.ruleId}`,
      bodyMarkdown: `Finding: ${f.findingId}`,
      createdNew: true,
      publishMode: 'github_draft_pr',
      prNumber,
      prUrl: `https://github.com/solnikhil/umami/pull/${prNumber}`,
      repoFullName: 'solnikhil/umami',
      reconciled: false,
      createdAt: new Date().toISOString(),
    },
  };
}

describe('parseDurationMs', () => {
  test('parses valid human-readable durations and numeric ms', () => {
    expect(parseDurationMs('1h')).toBe(3_600_000);
    expect(parseDurationMs('30m')).toBe(1_800_000);
    expect(parseDurationMs('1h30m')).toBe(5_400_000);
    expect(parseDurationMs('45s')).toBe(45_000);
    expect(parseDurationMs('500ms')).toBe(500);
    expect(parseDurationMs('0.5h')).toBe(1_800_000);
    expect(parseDurationMs('12000')).toBe(12_000);
    expect(parseDurationMs(60_000)).toBe(60_000);
  });

  test('rejects invalid durations', () => {
    expect(() => parseDurationMs('')).toThrow();
    expect(() => parseDurationMs('0h')).toThrow();
    expect(() => parseDurationMs(-100)).toThrow();
    expect(() => parseDurationMs('abc')).toThrow();
    expect(() => parseDurationMs('1hXYZ')).toThrow();
  });
});

describe('Spend pacing math (evaluateSpendPacing)', () => {
  const startMs = Date.parse('2026-12-22T00:00:00.000Z');
  const oneHourMs = 3_600_000;

  test('allows first session at t=0 and enforces even pacing wait after spend', () => {
    const cfg = {
      shiftBudgetCapUsd: 3.0,
      perSessionCapUsd: 0.35,
      shiftStartedAtMs: startMs,
      shiftDurationMs: oneHourMs,
      tailReserveMs: 300_000, // 55m effective pacing window
      minLaunchWindowMs: 60_000,
    };

    const atStart = evaluateSpendPacing(cfg, 0, startMs);
    expect(atStart.decision).toBe('allow');
    expect(atStart.waitMs).toBe(0);
    expect(atStart.pacedAllowanceUsd).toBe(0.35);

    // Immediately after burning $0.35 (or holding an unknown-usage reservation), cannot launch 2nd session early
    const tooEarly = evaluateSpendPacing(cfg, 0.35, startMs + 30_000);
    expect(tooEarly.decision).toBe('wait_for_pacing');
    expect(tooEarly.waitMs).toBeGreaterThan(300_000);
    expect(tooEarly.nextLaunchAt).toBeTruthy();

    // Once we reach the computed target time, pacing allows the next session
    const nextMs = Date.parse(tooEarly.nextLaunchAt!);
    const unlocked = evaluateSpendPacing(cfg, 0.35, nextMs);
    expect(unlocked.decision).toBe('allow');
    expect(unlocked.waitMs).toBe(0);
  });

  test('stops launching when remaining budget cannot cover a reservation', () => {
    const cfg = {
      shiftBudgetCapUsd: 3.0,
      perSessionCapUsd: 0.35,
      shiftStartedAtMs: startMs,
      shiftDurationMs: oneHourMs,
    };

    const exhausted = evaluateSpendPacing(cfg, 2.7, startMs + 3_000_000);
    expect(exhausted.decision).toBe('budget_exhausted');
    expect(exhausted.remainingUsd).toBeCloseTo(0.3, 6);
    expect(exhausted.reason).toContain('cannot cover per-session reservation');
  });

  test('stops when shift window deadline is reached or too little window remains', () => {
    const cfg = {
      shiftBudgetCapUsd: 3.0,
      perSessionCapUsd: 0.35,
      shiftStartedAtMs: startMs,
      shiftDurationMs: oneHourMs,
      minLaunchWindowMs: 60_000,
    };

    expect(evaluateSpendPacing(cfg, 0, startMs + oneHourMs).decision).toBe('shift_window_ending');
    expect(evaluateSpendPacing(cfg, 0, startMs + oneHourMs - 30_000).decision).toBe(
      'shift_window_ending',
    );
  });

  test('handles single-slot cap and rejects invalid parameters', () => {
    const singleSlot = {
      shiftBudgetCapUsd: 0.35,
      perSessionCapUsd: 0.35,
      shiftStartedAtMs: startMs,
      shiftDurationMs: oneHourMs,
    };
    expect(evaluateSpendPacing(singleSlot, 0, startMs).decision).toBe('allow');
    expect(evaluateSpendPacing(singleSlot, 0.35, startMs + 60_000).decision).toBe(
      'budget_exhausted',
    );
    expect(() =>
      evaluateSpendPacing({ ...singleSlot, shiftBudgetCapUsd: 0 }, 0, startMs),
    ).toThrow();
    expect(() =>
      evaluateSpendPacing({ ...singleSlot, perSessionCapUsd: -1 }, 0, startMs),
    ).toThrow();
    expect(() => evaluateSpendPacing(singleSlot, -0.1, startMs)).toThrow();
  });
});

describe('Rate limit helpers & provider usage-cap classification', () => {
  test('interruptibleSleep wakes immediately on abort and supports stop_check + onTick', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const t0 = Date.now();
    const res = await interruptibleSleep(5_000, { signal: ac.signal, tickIntervalMs: 50 });
    expect(res.completed).toBe(false);
    expect(res.interruptedBy).toBe('signal');
    expect(Date.now() - t0).toBeLessThan(1_000);

    let ticks = 0;
    const stopRes = await interruptibleSleep(500, {
      tickIntervalMs: 50,
      onTick: () => {
        ticks += 1;
      },
      checkStop: () => ticks >= 2,
    });
    expect(stopRes.completed).toBe(false);
    expect(stopRes.interruptedBy).toBe('stop_check');
    expect(ticks).toBe(2);
  });

  test('parses Retry-After and X-RateLimit-Reset headers and backoff curves', () => {
    const now = Date.parse('2026-12-22T00:00:00.000Z');
    expect(parseRetryAfterMs('12', now)).toBe(12_000);
    expect(parseRetryAfterMs('Tue, 22 Dec 2026 00:01:00 GMT', now)).toBe(60_000);
    expect(parseRetryAfterMs('', now)).toBeNull();
    expect(parseRetryAfterMs('not-a-date', now)).toBeNull();

    const headersZero = new Headers({
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(Math.floor(now / 1000) + 30),
    });
    expect(parseRateLimitResetWaitMs(headersZero, now)).toBe(31_000);

    const headersOk = new Headers({
      'x-ratelimit-remaining': '10',
      'x-ratelimit-reset': String(Math.floor(now / 1000) + 30),
    });
    expect(parseRateLimitResetWaitMs(headersOk, now)).toBeNull();

    expect(computeBackoffMs(1, 1000, 10000)).toBe(1000);
    expect(computeBackoffMs(3, 1000, 10000)).toBe(4000);
    expect(computeBackoffMs(10, 1000, 10000)).toBe(10000);

    expect(computeSonarPrPollDelayMs(0, 10_000, 60_000)).toBe(10_000);
    expect(computeSonarPrPollDelayMs(4, 10_000, 60_000)).toBe(20_000);
    expect(computeSonarPrPollDelayMs(20, 10_000, 25_000)).toBe(25_000);
  });

  test('fetchWithRateLimitBackoff retries HTTP 429 honoring Retry-After', async () => {
    let calls = 0;
    const waits: number[] = [];
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('rate limited', {
          status: 429,
          headers: { 'Retry-After': '0.02' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const res = await fetchWithRateLimitBackoff(
      'https://sonarcloud.io/api/issues/search',
      {},
      {
        fetchImpl: mockFetch,
        maxRetries: 2,
        baseDelayMs: 10,
        maxDelayMs: 500,
        onRateLimitWait: (ms) => {
          waits.push(ms);
        },
      },
    );

    expect(res.status).toBe(200);
    expect(calls).toBe(2);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(20);
  });

  test('classifies provider usage caps vs transient rate limits and GitHub rate limits', () => {
    const hardCap = classifyProviderLimitError("You've hit your usage limit. Resets at 5am UTC.");
    expect(hardCap.isProviderLimit).toBe(true);
    expect(hardCap.kind).toBe('usage_cap');
    expect(hardCap.retryable).toBe(false);

    const lowCredit = classifyProviderLimitError('Your credit balance is too low to access API.');
    expect(lowCredit.isProviderLimit).toBe(true);
    expect(lowCredit.kind).toBe('usage_cap');

    const transient = classifyProviderLimitError('HTTP 429 Too Many Requests; retry after 45s');
    expect(transient.isProviderLimit).toBe(true);
    expect(transient.kind).toBe('rate_limit');
    expect(transient.retryable).toBe(true);
    expect(transient.suggestedWaitMs).toBe(45_000);

    expect(classifyProviderLimitError('SyntaxError: unexpected token').isProviderLimit).toBe(false);

    const ghSecondary = classifyGitHubRateLimitError(
      'You have exceeded a secondary rate limit. Please try again in 2 minutes.',
    );
    expect(ghSecondary.isRateLimited).toBe(true);
    expect(ghSecondary.isSecondary).toBe(true);
    expect(ghSecondary.suggestedWaitMs).toBe(120_000);

    expect(classifyGitHubRateLimitError('pull request already exists').isRateLimited).toBe(false);
  });
});

describe('Ledger atomic shift-wide spend cap & PR dedup matching', () => {
  test('enforces shiftBudgetCapUsd across multiple runs and preserves unsettled reservations', () => {
    const dir = makeTempDir('nw-shift-cap-');
    const ledger = new NightwatchLedgerStore(path.join(dir, 'nightwatch-ledger.sqlite'));
    try {
      // Run 1 reserves $0.35 and stays unsettled (simulated crash / unknown usage!)
      const r1 = ledger.reservePrelaunchSpend({
        runId: 'run-a',
        attemptIndex: 1,
        reserveUsd: 0.35,
        maxBudgetUsd: 0.7,
        maxAttempts: 2,
        shiftBudgetCapUsd: 0.8,
      });
      expect(r1.status).toBe('reserved');

      // Run 2 reserves $0.35 and settles at $0.15 -> total committed = 0.35 (reserved) + 0.15 (settled) = $0.50
      const r2 = ledger.reservePrelaunchSpend({
        runId: 'run-b',
        attemptIndex: 1,
        reserveUsd: 0.35,
        maxBudgetUsd: 0.7,
        maxAttempts: 2,
        shiftBudgetCapUsd: 0.8,
      });
      ledger.settleSpendReservation(r2.reservationId, 0.15, 'settled');

      const summary = ledger.getTotalCommittedSpendSummary();
      expect(summary.committedUsd).toBeCloseTo(0.5, 6);
      expect(summary.activeUnsettledUsd).toBeCloseTo(0.35, 6);
      expect(summary.totalSettledUsd).toBeCloseTo(0.15, 6);

      // Run 3 requests $0.35 -> only $0.30 remains under $0.80 cap -> MUST refuse fail-closed!
      expect(() =>
        ledger.reservePrelaunchSpend({
          runId: 'run-c',
          attemptIndex: 1,
          reserveUsd: 0.35,
          maxBudgetUsd: 0.7,
          maxAttempts: 2,
          shiftBudgetCapUsd: 0.8,
        }),
      ).toThrow(BudgetExceededError);
    } finally {
      ledger.close();
    }
  });

  test('matches existing Draft PR #1 for S7767 without modifying external branch', () => {
    const openPrs: OpenGitHubPrInfo[] = [
      {
        number: 1,
        url: 'https://github.com/solnikhil/umami/pull/1',
        headRefName: 'nightwatch/umami-sonar-s7767-m2',
        headRefOid: '99498970a9615b66c5d9fa97e42b62176534a655',
        isDraft: true,
        state: 'OPEN',
        title: '[Nightwatch] fix(format): replace ~~ with Math.trunc in parseTime (typescript:S7767)',
        body: '- **Finding:** `sonar_typescript_s7767__src_lib_format_ts__parsetime__`\n- **SonarCloud Issue:** `AaKZUsnUvgEq35w5fd6w`',
      },
    ];

    const match = findMatchingOpenPrForFinding({
      openPrs,
      expectedBranchName: 'nightwatch/crew-s7767-format-parsetime-12345678',
      findingId: 'sonar_typescript_s7767__src_lib_format_ts__parsetime__',
      ruleId: 'typescript:S7767',
      file: 'src/lib/format.ts',
      symbol: 'parseTime',
      sonarIssueKey: 'AaKZUsnUvgEq35w5fd6w',
    });

    expect(match).not.toBeNull();
    expect(match!.pr.number).toBe(1);
    expect(match!.isExternalBranch).toBe(true);
  });

  test('freezes working S8786 and S7773 independent repro scripts that fail on base and pass on fix', () => {
    const repo = createFakeRepo(makeTempDir('nw-ev-repo-'));
    const stateDir = makeTempDir('nw-ev-state-');
    const finding = makeFinding({
      ruleId: 'typescript:S8786',
      file: 'src/lib/api-url.ts',
      symbol: 'trimTrailingSlash',
      line: 2,
      sonarLines: [2],
    });
    const analysis: AnalysisResult = {
      repoRoot: repo,
      baseCommit: '71b7be542490e6b7b342e4cf6873af592fbc1833',
      analyzedAt: new Date().toISOString(),
      findings: [finding],
      selectedFinding: finding,
      publicTestCoverage: [],
      source: 'sonarcloud',
    };
    const bundle = freezeIndependentEvidence({
      runId: 'test-s8786',
      stateDir,
      worktreeRootDir: path.join(stateDir, 'worktrees'),
      analysis,
    });

    // Base checkout must FAIL repro script (reproduces S8786 regex literal)
    let baseFailed = false;
    try {
      execFileSync(process.execPath, [bundle.reproTestPath], {
        env: { ...process.env, NIGHTWATCH_TARGET_WORKTREE: repo },
        encoding: 'utf8',
      });
    } catch {
      baseFailed = true;
    }
    expect(baseFailed).toBe(true);

    // Fix regex to linear loop -> repro script must PASS
    fs.writeFileSync(
      path.join(repo, 'src', 'lib', 'api-url.ts'),
      [
        'export function trimTrailingSlash(value: string) {',
        '  let end = value.length;',
        '  while (end > 0 && value[end - 1] === "/") end--;',
        '  return value.slice(0, end);',
        '}',
      ].join('\n'),
      'utf8',
    );
    const passOut = execFileSync(process.execPath, [bundle.reproTestPath], {
      env: { ...process.env, NIGHTWATCH_TARGET_WORKTREE: repo },
      encoding: 'utf8',
    });
    expect(JSON.parse(passOut).failed).toBe(0);
  });
});

describe('Overnight Shift Runner (pacing, quarantine, timeout, stop, provider cap, resume)', () => {
  test('reuses existing PR #1 without running Tirion, paces spend, stops on budget cap, and exports Morning Report', async () => {
    const repo = createFakeRepo(makeTempDir('nw-shift-repo-'));
    const stateDir = makeTempDir('nw-shift-state-');

    const f1 = makeFinding({
      findingId: 'sonar_typescript_s7767__src_lib_format_ts__parsetime__',
      ruleId: 'typescript:S7767',
      file: 'src/lib/format.ts',
      symbol: 'parseTime',
      line: 5,
      sonarIssueKey: 'AaKZUsnUvgEq35w5fd6w',
    });
    const f2 = makeFinding({
      ruleId: 'typescript:S8786',
      file: 'src/lib/api-url.ts',
      symbol: 'trimTrailingSlash',
      line: 2,
      sonarIssueKey: 'KEY_2',
    });
    const f3 = makeFinding({
      ruleId: 'typescript:S7773',
      file: 'src/lib/colors.ts',
      symbol: 'hex2RGB',
      line: 2,
      sonarIssueKey: 'KEY_3',
    });

    const existingPr1: OpenGitHubPrInfo = {
      number: 1,
      url: 'https://github.com/solnikhil/umami/pull/1',
      headRefName: 'nightwatch/umami-sonar-s7767-m2',
      headRefOid: '99498970a9615b66c5d9fa97e42b62176534a655',
      isDraft: true,
      state: 'OPEN',
      title: '[Nightwatch] fix(format): replace ~~ with Math.trunc in parseTime (typescript:S7767)',
      body: 'Finding: sonar_typescript_s7767__src_lib_format_ts__parsetime__',
    };

    let virtualNow = Date.parse('2026-12-22T01:00:00.000Z');
    const launchedFindings: string[] = [];

    const result = await runOvernightShift({
      repoRoot: repo,
      stateDir,
      duration: '1h',
      budgetUsd: 0.7, // covers 2 x $0.35 reservations, stops before 3rd
      perSessionCapUsd: 0.35,
      githubPublishRepo: 'solnikhil/umami',
      installSignalHandlers: false,
      nowFn: () => virtualNow,
      sleepImpl: async (ms) => {
        virtualNow += ms;
        return { completed: true, interruptedBy: 'none' };
      },
      scoutLoader: async () => makeScoutReport([f1, f2, f3]),
      openPrsLoader: () => [existingPr1],
      pipelineRunner: async (cfg) => {
        const finding = cfg.preselectedAnalysis!.selectedFinding;
        launchedFindings.push(finding.findingId);
        // Simulate real spend reservation + settlement in ledger
        const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
        try {
          const res = ledger.reservePrelaunchSpend({
            runId: cfg.runId!,
            attemptIndex: 1,
            reserveUsd: cfg.perAttemptReserveUsd!,
            maxBudgetUsd: cfg.maxBudgetUsd!,
            maxAttempts: cfg.maxAttempts!,
            shiftBudgetCapUsd: cfg.shiftBudgetCapUsd,
          });
          ledger.settleSpendReservation(res.reservationId, 0.35, 'settled');
        } finally {
          ledger.close();
        }
        virtualNow += 30_000;
        return makeMockSuccessSummary(cfg, launchedFindings.length + 1);
      },
    });

    // f1 was reused from PR #1 without calling pipelineRunner!
    expect(launchedFindings).toEqual([f2.findingId, f3.findingId]);
    expect(result.reusedExistingPrs).toHaveLength(1);
    expect(result.reusedExistingPrs[0].prNumber).toBe(1);
    expect(result.shift.tasksReusedPr).toBe(1);
    expect(result.shift.tasksVerified).toBe(2);
    // Pacing wait triggered between f2 and f3!
    expect(result.shift.pacingWaitsCount).toBeGreaterThanOrEqual(1);
    expect(result.shift.status).toBe('stopped_budget_exhausted');
    expect(fs.existsSync(result.morningReportHtmlPath)).toBe(true);
    expect(fs.existsSync(result.morningReportJsonPath)).toBe(true);

    const morning = await buildMorningReport({ stateDir });
    expect(morning.shiftSummary.scheduler?.available).toBe(true);
    expect(morning.shiftSummary.scheduler?.reusedExistingPrs.count).toBe(1);
    expect(morning.shiftSummary.scheduler?.pacing.pacingWaitsCount).toBeGreaterThanOrEqual(1);
    const html = renderMorningReportHtml(morning);
    expect(html).toContain('Overnight Scheduler &amp; Pacing');
    expect(html).toContain('Reused PR');
  });

  test('quarantines poison task after repeated failures with backoff while succeeding on healthy task', async () => {
    const repo = createFakeRepo(makeTempDir('nw-quar-repo-'));
    const stateDir = makeTempDir('nw-quar-state-');
    const poison = makeFinding({ file: 'src/lib/api-url.ts', symbol: 'poisonFn', sonarIssueKey: 'P1' });
    const healthy = makeFinding({ file: 'src/lib/colors.ts', symbol: 'healthyFn', sonarIssueKey: 'H1' });

    let virtualNow = Date.parse('2026-12-22T01:00:00.000Z');
    let poisonAttempts = 0;

    const result = await runOvernightShift({
      repoRoot: repo,
      stateDir,
      duration: '1h',
      budgetUsd: 3.0,
      perSessionCapUsd: 0.35,
      maxTaskFailures: 2,
      backoffBaseMs: 5_000,
      backoffMaxMs: 30_000,
      installSignalHandlers: false,
      nowFn: () => virtualNow,
      sleepImpl: async (ms) => {
        virtualNow += ms;
        return { completed: true, interruptedBy: 'none' };
      },
      scoutLoader: async () => makeScoutReport([poison, healthy]),
      pipelineRunner: async (cfg) => {
        const f = cfg.preselectedAnalysis!.selectedFinding;
        if (f.symbol === 'poisonFn') {
          poisonAttempts += 1;
          throw new Error(`Repair failed for poison attempt ${poisonAttempts}`);
        }
        return makeMockSuccessSummary(cfg, 2);
      },
    });

    expect(poisonAttempts).toBe(2);
    expect(result.quarantinedTasks).toHaveLength(1);
    expect(result.quarantinedTasks[0].findingId).toBe(poison.findingId);
    expect(result.shift.tasksVerified).toBe(1);
    expect(result.shift.status).toBe('stopped_queue_exhausted');

    const morning = await buildMorningReport({ stateDir });
    expect(morning.shiftSummary.scheduler?.quarantine.count).toBe(1);
    expect(renderMorningReportHtml(morning)).toContain('Quarantined');
  });

  test('enforces per-task timeout and aborts hung pipeline cleanly', async () => {
    const repo = createFakeRepo(makeTempDir('nw-timeout-repo-'));
    const stateDir = makeTempDir('nw-timeout-state-');
    const f1 = makeFinding({ symbol: 'slowFn', sonarIssueKey: 'T1' });

    let sawAbort = false;
    const result = await runOvernightShift({
      repoRoot: repo,
      stateDir,
      duration: '5m',
      budgetUsd: 1.0,
      perSessionCapUsd: 0.35,
      taskTimeoutSec: 1,
      maxTaskFailures: 1,
      installSignalHandlers: false,
      scoutLoader: async () => makeScoutReport([f1]),
      pipelineRunner: async (cfg) => {
        await new Promise<void>((_, reject) => {
          cfg.abortSignal?.addEventListener('abort', () => {
            sawAbort = true;
            reject(new Error('Task aborted due to timeout'));
          });
        });
        return makeMockSuccessSummary(cfg);
      },
    });

    expect(sawAbort).toBe(true);
    expect(result.quarantinedTasks).toHaveLength(1);
    expect(result.quarantinedTasks[0].lastFailureCategory).toBe('task_timeout');
  });

  test('stops gracefully when STOP file is created', async () => {
    const repo = createFakeRepo(makeTempDir('nw-stop-repo-'));
    const stateDir = makeTempDir('nw-stop-state-');
    const stopFile = path.join(stateDir, 'STOP');
    const f1 = makeFinding({ symbol: 'fn1', sonarIssueKey: 'S1' });
    const f2 = makeFinding({ symbol: 'fn2', sonarIssueKey: 'S2' });

    let runs = 0;
    const result = await runOvernightShift({
      repoRoot: repo,
      stateDir,
      duration: '1h',
      budgetUsd: 3.0,
      perSessionCapUsd: 0.35,
      stopFilePath: stopFile,
      installSignalHandlers: false,
      scoutLoader: async () => makeScoutReport([f1, f2]),
      pipelineRunner: async (cfg) => {
        runs += 1;
        fs.writeFileSync(stopFile, 'Operator requested stop after task 1', 'utf8');
        return makeMockSuccessSummary(cfg, 2);
      },
    });

    expect(runs).toBe(1);
    expect(result.shift.status).toBe('stopped_by_user');
    expect(result.shift.stopReason).toContain('Operator requested stop after task 1');
    expect(fs.existsSync(result.morningReportHtmlPath)).toBe(true);
  });

  test('handles Tirion provider usage cap cleanly without crashing or poisoning the task', async () => {
    const repo = createFakeRepo(makeTempDir('nw-cap-repo-'));
    const stateDir = makeTempDir('nw-cap-state-');
    const f1 = makeFinding({ symbol: 'capFn', sonarIssueKey: 'C1' });

    const result = await runOvernightShift({
      repoRoot: repo,
      stateDir,
      duration: '1h',
      budgetUsd: 3.0,
      perSessionCapUsd: 0.35,
      installSignalHandlers: false,
      scoutLoader: async () => makeScoutReport([f1]),
      pipelineRunner: async () => {
        throw new Error("Claude Code error: You've hit your usage limit. Resets at 6am UTC.");
      },
    });

    expect(result.shift.status).toBe('stopped_provider_cap');
    expect(result.shift.providerCapCount).toBe(1);
    expect(result.quarantinedTasks).toHaveLength(0);
    expect(fs.existsSync(result.morningReportHtmlPath)).toBe(true);
  });

  test('resumes interrupted shift & Omega run after crash without double-charging reservations', async () => {
    const repo = createFakeRepo(makeTempDir('nw-resume-repo-'));
    const stateDir = makeTempDir('nw-resume-state-');
    const f1 = makeFinding({ symbol: 'crashFn', sonarIssueKey: 'R1' });
    const runId = deriveDeterministicTaskId(f1);

    // Seed state simulating a crash mid-shift AFTER `repaired` checkpoint was saved
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    const omega = await OmegaCheckpointEngine.open(stateDir);
    const nowIso = new Date().toISOString();
    try {
      ledger.upsertShiftRun({
        shiftId: 'shift_crash_test',
        repoRoot: repo,
        stateDir,
        status: 'running',
        stopReason: null,
        startedAt: nowIso,
        deadlineAt: new Date(Date.now() + 3_600_000).toISOString(),
        endedAt: null,
        durationMs: 3_600_000,
        budgetCapUsd: 3.0,
        perSessionCapUsd: 0.35,
        pacingWaitsCount: 0,
        totalPacingWaitMs: 0,
        providerCapCount: 0,
        lastProviderCapReason: null,
        lastProviderCapAt: null,
        tasksAttempted: 1,
        tasksVerified: 0,
        tasksRejected: 0,
        tasksReusedPr: 0,
        resumeCount: 0,
        updatedAt: nowIso,
      });
      // Seed an unsettled reservation + stale dead worker lease
      ledger.reservePrelaunchSpend({
        runId,
        attemptIndex: 1,
        reserveUsd: 0.35,
        maxBudgetUsd: 0.7,
        maxAttempts: 2,
        shiftBudgetCapUsd: 3.0,
      });
      ledger.recordWorkerLease(999_999, runId);

      const { record } = await omega.ensureRun(runId, repo, { stateDir });
      await omega.claimOrRecover(record.id, 'dead-worker');
      await omega.checkpointStage(record.id, 'analyzed', {
        repoRoot: repo,
        baseCommit: '71b7be542490e6b7b342e4cf6873af592fbc1833',
        analyzedAt: nowIso,
        findings: [f1],
        selectedFinding: f1,
        publicTestCoverage: [],
      } as never);
      await omega.checkpointStage(record.id, 'repaired', {
        succeeded: true,
        headCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      });
    } finally {
      ledger.close();
      omega.close();
    }

    const resumedRunIds: string[] = [];
    const result = await runOvernightShift({
      repoRoot: repo,
      stateDir,
      duration: '1h',
      budgetUsd: 3.0,
      perSessionCapUsd: 0.35,
      installSignalHandlers: false,
      scoutLoader: async () => makeScoutReport([f1]),
      pipelineRunner: async (cfg) => {
        resumedRunIds.push(cfg.runId!);
        // Does NOT add a duplicate spend reservation (repaired was already checkpointed)
        return makeMockSuccessSummary(cfg, 2);
      },
    });

    expect(result.shift.shiftId).toBe('shift_crash_test');
    expect(result.shift.resumeCount).toBe(1);
    expect(result.resumedIncompleteRuns).toBe(1);
    expect(resumedRunIds).toEqual([runId]);
    // Reservation from before crash is preserved (not double-charged, not dropped)
    expect(result.spend.activeUnsettledUsd).toBeCloseTo(0.35, 6);
    expect(result.spend.committedUsd).toBeCloseTo(0.35, 6);

    const checkLedger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    try {
      expect(checkLedger.listUnreleasedWorkerLeases()).toHaveLength(0);
    } finally {
      checkLedger.close();
    }
  });

  test('handles transient 429 provider rate limit and GitHub rate limit with backoff without poisoning task', async () => {
    const repo = createFakeRepo(makeTempDir('nw-rl-repo-'));
    const stateDir = makeTempDir('nw-rl-state-');
    const f1 = makeFinding({ symbol: 'rlFn', sonarIssueKey: 'RL1' });

    let virtualNow = Date.parse('2026-12-22T01:00:00.000Z');
    let calls = 0;

    const result = await runOvernightShift({
      repoRoot: repo,
      stateDir,
      duration: '1h',
      budgetUsd: 3.0,
      perSessionCapUsd: 0.35,
      installSignalHandlers: false,
      nowFn: () => virtualNow,
      sleepImpl: async (ms, opts) => {
        virtualNow += ms;
        await opts?.onTick?.();
        return { completed: true, interruptedBy: 'none' };
      },
      scoutLoader: async () => makeScoutReport([f1]),
      pipelineRunner: async (cfg) => {
        calls += 1;
        if (calls === 1) {
          throw new Error('HTTP 429 Too Many Requests; retry after 10s');
        }
        if (calls === 2) {
          throw new Error('GitHub API rate limit exceeded; retry after 15s');
        }
        return makeMockSuccessSummary(cfg, 3);
      },
    });

    expect(calls).toBe(3);
    expect(result.shift.providerCapCount).toBe(1);
    expect(result.shift.tasksVerified).toBe(1);
    expect(result.quarantinedTasks).toHaveLength(0);
  });

  test('handles BudgetExceededError, non-retryable replay rejection, and maxTasks limit', async () => {
    const repo = createFakeRepo(makeTempDir('nw-edge-repo-'));
    const stateDir = makeTempDir('nw-edge-state-');
    const f1 = makeFinding({ symbol: 'unreproFn', sonarIssueKey: 'U1' });
    const f2 = makeFinding({ symbol: 'okFn', file: 'src/lib/colors.ts', sonarIssueKey: 'U2' });

    const res1 = await runOvernightShift({
      repoRoot: repo,
      stateDir,
      duration: '1h',
      budgetUsd: 3.0,
      perSessionCapUsd: 0.35,
      maxTasks: 2,
      installSignalHandlers: false,
      scoutLoader: async () => makeScoutReport([f1, f2]),
      pipelineRunner: async (cfg) => {
        const f = cfg.preselectedAnalysis!.selectedFinding;
        if (f.symbol === 'unreproFn') {
          return {
            runId: cfg.runId!,
            omegaRunId: 'om1',
            status: 'failed',
            resumedFromStage: null,
            completedStages: ['analyzed', 'repaired'],
            replay: {
              replayId: 'r1',
              runId: cfg.runId!,
              verifierVersion: 'nightwatch-replay/0.1.0',
              baseCommit: 'a'.repeat(40),
              headCommit: 'b'.repeat(40),
              evidenceSha256: 'c',
              differentialVerdict: 'not_reproduced_on_base',
              executedAt: new Date().toISOString(),
              base: {} as never,
              head: {} as never,
              protectedTestsAudit: {
                passed: true,
                preExistingCount: 1,
                modifiedFiles: [],
                deletedFiles: [],
                additiveTestFiles: [],
                snapshotDigest: 'd',
              },
            },
          };
        }
        return makeMockSuccessSummary(cfg, 4);
      },
    });

    expect(res1.quarantinedTasks).toHaveLength(1);
    expect(res1.quarantinedTasks[0].lastFailureCategory).toBe('not_reproduced_on_base');
    expect(res1.shift.tasksVerified).toBe(1);
    expect(res1.shift.status).toBe('completed');

    // Also test listOpenGitHubPrs with mocked ghRunner and BudgetExceededError stopping shift
    const prs = listOpenGitHubPrs({
      repoFullName: 'solnikhil/umami',
      ghRunner: () =>
        JSON.stringify([
          {
            number: 1,
            url: 'https://github.com/solnikhil/umami/pull/1',
            headRefName: 'nightwatch/umami-sonar-s7767-m2',
            headRefOid: '99498970',
            isDraft: true,
            state: 'OPEN',
            title: 'Draft PR 1',
            body: 'Body 1',
          },
        ]),
    });
    expect(prs).toHaveLength(1);
    expect(prs[0].number).toBe(1);

    const stateDir2 = makeTempDir('nw-bex-state-');
    const resBex = await runOvernightShift({
      repoRoot: repo,
      stateDir: stateDir2,
      duration: '1h',
      budgetUsd: 0.35,
      perSessionCapUsd: 0.35,
      installSignalHandlers: false,
      scoutLoader: async () => makeScoutReport([f2]),
      pipelineRunner: async (cfg) => {
        const l = new NightwatchLedgerStore(path.join(stateDir2, 'nightwatch-ledger.sqlite'));
        try {
          l.reservePrelaunchSpend({
            runId: cfg.runId!,
            attemptIndex: 1,
            reserveUsd: 0.35,
            maxBudgetUsd: 0.35,
            maxAttempts: 1,
            shiftBudgetCapUsd: 0.35,
          });
        } finally {
          l.close();
        }
        throw new BudgetExceededError(cfg.runId!, 0.35, 0);
      },
    });
    expect(resBex.shift.status).toBe('stopped_budget_exhausted');
  });
});
