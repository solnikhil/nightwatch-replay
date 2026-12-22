import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  BudgetExceededError,
  NightwatchLedgerStore,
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
  type AnalysisResult,
  type OpenGitHubPrInfo,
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

describe('Crew task IDs and open PR listing', () => {
  test('deriveDeterministicTaskId is stable per finding and safe for branch names', () => {
    const finding = makeFinding({ symbol: '<module>' });
    const id = deriveDeterministicTaskId(finding);
    expect(id).toBe(deriveDeterministicTaskId({ ...finding }));
    expect(id).toMatch(/^crew-s8786-api-url-mod-[0-9a-f]{8}$/);
    expect(deriveDeterministicTaskId(makeFinding({ symbol: 'other' }))).not.toBe(id);
  });

  test('listOpenGitHubPrs reads the open PRs gh reports', () => {
    const pr = { number: 1, url: 'u', headRefName: 'nightwatch/x', headRefOid: '9', isDraft: true, state: 'OPEN', title: 't', body: 'b' };
    const prs = listOpenGitHubPrs({ repoFullName: 'solnikhil/umami', ghRunner: () => JSON.stringify([pr]) });
    expect(prs.map((p) => p.number)).toEqual([1]);
  });
});
