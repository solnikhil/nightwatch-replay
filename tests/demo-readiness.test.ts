import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  NightwatchLedgerStore,
  OmegaCheckpointEngine,
  SUPPORTED_SAFE_RULES,
  VERIFIER_VERSION,
  acquireControllerLock,
  buildDefaultUmamiE2eTargets,
  buildMorningReport,
  buildPrBodyMarkdown,
  captureRecoverySnapshot,
  formatPreflightReportText,
  inspectLiveProcessTree,
  listLiveTirionPids,
  parseGhAuthScopes,
  parsePowerCfgIndices,
  parseWindowsTasklistPids,
  pickRandomKillDelayMs,
  planKillScheduleMs,
  renderMorningReportHtml,
  renderNineAmHtmlReport,
  renderRecoveryProofMarkdown,
  resolveExecutable,
  resolveKillWindowOptions,
  runAutomatedRecoveryProof,
  runBehavioralE2eReplay,
  runOvernightShift,
  runPreflightChecks,
  verifyPostRecoveryInvariants,
  type AnalysisResult,
  type CommitBoundReceipt,
  type DifferentialReplayResult,
  type E2eReplayTargetSpec,
  type FrozenEvidenceBundle,
  type RecoverySnapshot,
  type SonarFullRankingReport,
  type StaticFinding,
} from '../src/index.js';
import type { NineAmReportData } from '../src/report-html.js';
import { writePidRecord } from '../src/scoped-tirion.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function linkNodeModules(targetDir: string): void {
  const src = path.resolve(process.cwd(), 'node_modules');
  const dst = path.join(targetDir, 'node_modules');
  try {
    fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    // best-effort
  }
}

function runGit(args: string[], cwd: string): string {
  return execFileSync(resolveExecutable('git'), args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows handle teardown best-effort
    }
  }
});

describe('Preflight checks & parsers', () => {
  test('parses gh auth scopes, tasklist CSV PIDs, and powercfg hex indices', () => {
    const parsedGh = parseGhAuthScopes(
      "github.com\n  ✓ Logged in to github.com account solnikhil\n  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'\n",
    );
    expect(parsedGh.loggedIn).toBe(true);
    expect(parsedGh.scopes).toEqual(['gist', 'read:org', 'repo', 'workflow']);

    expect(parseGhAuthScopes('You are not logged into any GitHub hosts.')).toEqual({
      loggedIn: false,
      scopes: [],
    });

    expect(
      parseWindowsTasklistPids(
        '"tirion.exe","12345","Console","1","45,000 K"\r\n"tirion.exe","67890","Console","1","12,000 K"\r\n',
      ),
    ).toEqual([12345, 67890]);
    expect(
      parseWindowsTasklistPids('INFO: No tasks are running which match the specified criteria.'),
    ).toEqual([]);

    expect(
      parsePowerCfgIndices(
        '    Current AC Power Setting Index: 0x00000000\n    Current DC Power Setting Index: 0x0000012c\n',
      ),
    ).toEqual({ acSeconds: 0, dcSeconds: 300 });
  });

  test('runPreflightChecks passes cleanly on healthy Windows config and reports power warnings without changing settings', async () => {
    const repoDir = makeTempDir('nw-pre-repo-');
    const stateDir = path.join(makeTempDir('nw-pre-root-'), 'fresh-state');
    fs.mkdirSync(path.join(repoDir, 'node_modules'), { recursive: true });

    const execCalls: Array<{ file: string; args: readonly string[] }> = [];
    const execMock = (file: string, args: readonly string[]): string => {
      execCalls.push({ file, args });
      const joined = args.join(' ');
      if (file.includes('tirion')) {
        if (args[0] === '--version') return 'tirion 0.5.0';
        return 'name  status\nclaude_code  + ok  -  13  -\n';
      }
      if (file.includes('gh')) {
        return "github.com\n  ✓ Logged in to github.com account solnikhil\n  - Token scopes: 'repo', 'workflow'\n";
      }
      if (file.includes('git')) {
        if (joined.includes('rev-parse')) return '71b7be542490e6b7b342e4cf6873af592fbc1833';
        return '';
      }
      if (file.toLowerCase().includes('tasklist')) {
        return 'INFO: No tasks are running which match the specified criteria.';
      }
      if (file.toLowerCase().includes('powercfg')) {
        if (args[0] === '/getactivescheme') return 'Power Scheme GUID: 381b (Balanced)';
        if (joined.includes('STANDBYIDLE')) {
          return 'Current AC Power Setting Index: 0x00000000\nCurrent DC Power Setting Index: 0x0000012c\n';
        }
        if (joined.includes('HIBERNATEIDLE')) {
          return 'Current AC Power Setting Index: 0x00000000\nCurrent DC Power Setting Index: 0x00002a30\n';
        }
        return 'Current AC Power Setting Index: 0x00000000\n';
      }
      return '';
    };

    const fetchMock = (async () =>
      new Response(
        JSON.stringify({
          branches: [{ name: 'master', commit: { sha: '71b7be542490e6b7b342e4cf6873af592fbc1833' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch;

    const report = await runPreflightChecks({
      repoRoot: repoDir,
      stateDir,
      duration: '6h',
      budgetUsd: 8.0,
      perSessionCapUsd: 0.35,
      publishMode: 'github',
      githubPublishRepo: 'solnikhil/umami',
      platform: 'win32',
      execFileFn: execMock,
      resolveExecFn: (name) => `C:\\fake\\${name}.exe`,
      fetchImpl: fetchMock,
      statfsFn: () => ({ bavail: 100 * 1024 * 1024, blocks: 200 * 1024 * 1024, bsize: 4096 }),
    });

    expect(report.ready).toBe(true);
    expect(report.counts.fail).toBe(0);
    expect(report.powerSettings?.modifiedAnySetting).toBe(false);
    expect(report.powerSettings?.acSleepSeconds).toBe(0);
    expect(report.powerSettings?.dcSleepSeconds).toBe(300);
    expect(report.powerSettings?.warnings.length).toBeGreaterThanOrEqual(2);
    // Ensure powercfg was only ever called with read-only /getactivescheme or /q
    const powerCalls = execCalls.filter((c) => c.file.toLowerCase().includes('powercfg'));
    expect(powerCalls.every((c) => c.args[0] === '/getactivescheme' || c.args[0] === '/q')).toBe(
      true,
    );

    const text = formatPreflightReportText(report);
    expect(text).toContain('Overall: READY');
    expect(text).toContain('No Windows power settings were modified');
  });

  test('runPreflightChecks fails closed on dirty repo, non-fresh state, active lock, orphans, missing scope, and bad budget', async () => {
    const repoDir = makeTempDir('nw-pre-dirty-');
    const stateDir = makeTempDir('nw-pre-used-');
    fs.writeFileSync(path.join(stateDir, 'existing.txt'), 'not fresh');
    writePidRecord(stateDir, { controllers: [], pids: [4242] });
    const lock = acquireControllerLock(stateDir);

    try {
      const execMock = (file: string, args: readonly string[]): string => {
        const joined = args.join(' ');
        if (file.includes('tirion')) {
          if (args[0] === '--version') return 'tirion 0.5.0';
          return 'claude_code  - not configured  -  13  -\n';
        }
        if (file.includes('gh')) {
          return "github.com\n  ✓ Logged in to github.com account solnikhil\n  - Token scopes: 'gist'\n";
        }
        if (file.includes('git')) {
          if (joined.includes('rev-parse')) return '1111111111111111111111111111111111111111';
          return ' M src/lib/date.ts\n';
        }
        if (file.toLowerCase().includes('tasklist')) {
          return '"tirion.exe","4242","Console","1","20,000 K"\r\n';
        }
        if (file.toLowerCase().includes('powercfg')) {
          if (args[0] === '/getactivescheme') return 'Balanced';
          return 'Current AC Power Setting Index: 0x00000384\nCurrent DC Power Setting Index: 0x0000012c\n';
        }
        return '';
      };

      const fetchFail = (async () =>
        new Response('down', { status: 503 })) as unknown as typeof fetch;

      const report = await runPreflightChecks({
        repoRoot: repoDir,
        stateDir,
        duration: '6h',
        budgetUsd: 0.2,
        perSessionCapUsd: 0.5,
        publishMode: 'github',
        githubPublishRepo: 'solnikhil/umami',
        platform: 'win32',
        execFileFn: execMock,
        resolveExecFn: (name) => `C:\\fake\\${name}.exe`,
        fetchImpl: fetchFail,
        statfsFn: () => ({ bavail: 100_000, blocks: 10_000_000, bsize: 4096 }),
      });

      expect(report.ready).toBe(false);
      const byId = new Map(report.checks.map((c) => [c.id, c]));
      expect(byId.get('tirion_cli')?.status).toBe('fail');
      expect(byId.get('github_auth')?.status).toBe('fail');
      expect(byId.get('sonar_api')?.status).toBe('fail');
      expect(byId.get('disk_space')?.status).toBe('fail');
      expect(byId.get('target_baseline')?.status).toBe('fail');
      expect(byId.get('state_dir_fresh')?.status).toBe('fail');
      expect(byId.get('controller_lock')?.status).toBe('fail');
      expect(byId.get('orphan_tirion')?.status).toBe('fail');
      expect(byId.get('budget_config')?.status).toBe('fail');
      expect(byId.get('windows_power')?.status).toBe('warn');
      expect(report.powerSettings?.acSleepSeconds).toBe(900);
    } finally {
      lock.close();
    }
  });

  test('runPreflightChecks supports non-Windows platform and allowExistingStateDir', async () => {
    const repoDir = makeTempDir('nw-pre-posix-');
    const stateDir = makeTempDir('nw-pre-posix-state-');
    fs.writeFileSync(path.join(stateDir, 'marker'), 'x');

    const report = await runPreflightChecks({
      repoRoot: repoDir,
      stateDir,
      duration: '1h',
      budgetUsd: 2.0,
      perSessionCapUsd: 0.25,
      publishMode: 'local',
      allowExistingStateDir: true,
      platform: 'linux',
      execFileFn: (file, args) => {
        if (file.includes('tirion')) return args[0] === '--version' ? 'tirion 0.5.0' : 'claude_code + ok';
        if (file.includes('gh')) return 'Logged in to github.com\nToken scopes: repo';
        if (file.includes('git')) return args.includes('rev-parse') ? 'a'.repeat(40) : '';
        throw new Error('no matching process');
      },
      resolveExecFn: (name) => `/usr/bin/${name}`,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ branches: [{ name: 'master', commit: { sha: 'a'.repeat(40) } }] }), {
          status: 200,
        })) as unknown as typeof fetch,
      statfsFn: () => ({ bavail: 50 * 1024 * 1024, blocks: 100 * 1024 * 1024, bsize: 4096 }),
    });

    expect(report.ready).toBe(true);
    expect(report.powerSettings).toBeNull();
    expect(report.checks.find((c) => c.id === 'state_dir_fresh')?.status).toBe('warn');
    expect(report.checks.find((c) => c.id === 'orphan_tirion')?.status).toBe('pass');
  });

  test('runPreflightChecks handles missing executables, thrown errors, and warn thresholds cleanly', async () => {
    const missingRepo = path.join(makeTempDir('nw-pre-missing-'), 'does-not-exist');
    const stateDir = path.join(makeTempDir('nw-pre-err-'), 'fresh');

    const report = await runPreflightChecks({
      repoRoot: missingRepo,
      stateDir,
      duration: 'not-a-duration',
      budgetUsd: 5.0,
      perSessionCapUsd: 0.35,
      publishMode: 'local',
      platform: 'win32',
      resolveExecFn: () => {
        throw new Error('binary not found');
      },
      execFileFn: () => {
        throw new Error('command failed');
      },
      fetchImpl: (async () => {
        throw new Error('network unreachable');
      }) as unknown as typeof fetch,
      statfsFn: () => {
        throw new Error('statfs unavailable');
      },
    });

    expect(report.ready).toBe(false);
    expect(report.checks.find((c) => c.id === 'tirion_cli')?.status).toBe('fail');
    expect(report.checks.find((c) => c.id === 'github_auth')?.status).toBe('warn');
    expect(report.checks.find((c) => c.id === 'sonar_api')?.status).toBe('fail');
    expect(report.checks.find((c) => c.id === 'disk_space')?.status).toBe('warn');
    expect(report.checks.find((c) => c.id === 'target_baseline')?.status).toBe('fail');
    expect(report.checks.find((c) => c.id === 'budget_config')?.status).toBe('fail');
    expect(report.checks.find((c) => c.id === 'windows_power')?.status).toBe('warn');

    // Also test tirion providers list throwing + missing profile + warn disk space
    const repoDir = makeTempDir('nw-pre-warn-');
    const report2 = await runPreflightChecks({
      repoRoot: repoDir,
      stateDir: path.join(makeTempDir('nw-pre-warn2-'), 'fresh2'),
      duration: '2h',
      budgetUsd: -1,
      perSessionCapUsd: 0.35,
      tirionProviderProfile: 'missing_provider',
      publishMode: 'local',
      platform: 'win32',
      resolveExecFn: (n) => `C:\\fake\\${n}.exe`,
      execFileFn: (file, args) => {
        if (file.includes('tirion')) {
          if (args[0] === '--version') return 'tirion 0.5.0';
          return 'claude_code + ok\n';
        }
        if (file.includes('gh')) throw new Error('gh failed');
        if (file.includes('git')) return args.includes('rev-parse') ? 'a'.repeat(40) : '';
        if (file.toLowerCase().includes('tasklist')) throw new Error('tasklist denied');
        if (file.toLowerCase().includes('powercfg')) {
          if (args[0] === '/getactivescheme') return 'Balanced';
          return 'Current AC Power Setting Index: 0x00000000\nCurrent DC Power Setting Index: 0x00000000\n';
        }
        return '';
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ branches: [{ name: 'master', commit: { sha: 'a'.repeat(40) } }] }), {
          status: 200,
        })) as unknown as typeof fetch,
      statfsFn: () => ({ bavail: 1_500_000, blocks: 10_000_000, bsize: 4096 }), // ~5.7 GB -> warn
    });

    expect(report2.checks.find((c) => c.id === 'tirion_cli')?.status).toBe('fail');
    expect(report2.checks.find((c) => c.id === 'disk_space')?.status).toBe('warn');
    expect(report2.checks.find((c) => c.id === 'target_baseline')?.status).toBe('warn');
    expect(report2.checks.find((c) => c.id === 'orphan_tirion')?.status).toBe('warn');
    expect(report2.checks.find((c) => c.id === 'windows_power')?.status).toBe('pass');
  });
});

describe('Recovery proof snapshot & post-recovery invariant verifier', () => {
  test('pickRandomKillDelayMs, resolveKillWindowOptions (minutes & seconds), and planKillScheduleMs (--kills 2)', () => {
    expect(pickRandomKillDelayMs(5000, 5000)).toBe(5000);
    for (let i = 0; i < 25; i++) {
      const val = pickRandomKillDelayMs(3000, 9000);
      expect(val).toBeGreaterThanOrEqual(3000);
      expect(val).toBeLessThanOrEqual(9000);
    }

    // Minute window resolution
    const minWin = resolveKillWindowOptions({
      minKillDelayMin: 30,
      maxKillDelayMin: 300,
      kills: 2,
    });
    expect(minWin.unitMode).toBe('minutes');
    expect(minWin.minDelayMs).toBe(30 * 60_000);
    expect(minWin.maxDelayMs).toBe(300 * 60_000);
    expect(minWin.kills).toBe(2);
    expect(minWin.killWindowMin).toEqual({ min: 30, max: 300 });

    // Stratified 2-kill schedule stays strictly inside [30m, 300m] with >= 5m separation
    for (let i = 0; i < 25; i++) {
      const sched = planKillScheduleMs({
        minDelayMs: minWin.minDelayMs,
        maxDelayMs: minWin.maxDelayMs,
        kills: 2,
      });
      expect(sched).toHaveLength(2);
      expect(sched[0]!).toBeGreaterThanOrEqual(30 * 60_000);
      expect(sched[1]!).toBeLessThanOrEqual(300 * 60_000);
      expect(sched[1]! - sched[0]!).toBeGreaterThanOrEqual(5 * 60_000);
    }

    // Validation errors fail closed
    expect(() =>
      resolveKillWindowOptions({ minKillDelayMin: 30, minKillDelaySec: 10 }),
    ).toThrow(/Cannot combine/);
    expect(() => resolveKillWindowOptions({ minKillDelayMin: 60, maxKillDelayMin: 30 })).toThrow(
      /Invalid minute kill window/,
    );
    expect(() => resolveKillWindowOptions({ kills: 0 })).toThrow(/Invalid --kills/);
    expect(() => resolveKillWindowOptions({ kills: 11 })).toThrow(/Invalid --kills/);
  });

  test('captureRecoverySnapshot + verifyPostRecoveryInvariants passes clean crash-recovery and catches violations', async () => {
    const stateDir = makeTempDir('nw-rec-proof-');
    const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
    const omega = await OmegaCheckpointEngine.open(stateDir);

    const startedAt = '2026-12-22T01:00:00.000Z';
    const deadlineAt = '2026-12-22T02:00:00.000Z';

    try {
      ledger.upsertShiftRun({
        shiftId: 'shift_test_1',
        repoRoot: '/fake',
        stateDir,
        status: 'running',
        stopReason: null,
        startedAt,
        deadlineAt,
        endedAt: null,
        durationMs: 3_600_000,
        budgetCapUsd: 0.75,
        perSessionCapUsd: 0.2,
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
        updatedAt: startedAt,
      });
      const res1 = ledger.reservePrelaunchSpend({
        runId: 'run-a',
        attemptIndex: 1,
        reserveUsd: 0.2,
        maxBudgetUsd: 0.75,
        maxAttempts: 2,
      });
      ledger.recordWorkerLease(99999, 'run-a');
      writePidRecord(stateDir, { controllers: [11111], pids: [99999] });

      const { record } = await omega.ensureRun('run-a', '/fake');
      await omega.claimOrRecover(record.id, 'worker-1');

      const preKill = await captureRecoverySnapshot({
        stateDir,
        phase: 'pre_kill',
        controllerPid: 11111,
        processTreeInspector: () => [
          { pid: 11111, parentPid: 1, name: 'node.exe' },
          { pid: 99999, parentPid: 11111, name: 'tirion.exe' },
        ],
        liveTirionInspector: () => [99999],
      });
      expect(preKill.unsettledReservations).toHaveLength(1);
      expect(preKill.omegaRuns[0]?.status).toBe('running');
      expect(preKill.liveProcessTree).toHaveLength(2);

      // Post-kill: 0 live tirion processes
      const postKill: RecoverySnapshot = {
        ...preKill,
        phase: 'post_kill',
        liveProcessTree: [],
        liveTirionPids: [],
      };

      // Simulate recovery: release stale lease, recover Omega run, attempt 2 settled, PR staged, shift completed
      ledger.releaseWorkerLeaseByPid(99999);
      await omega.claimOrRecover(record.id, 'worker-2', { recoverIfRunning: true });
      await omega.markSucceeded(record.id, { runId: 'run-a' });
      const res2 = ledger.reservePrelaunchSpend({
        runId: 'run-a',
        attemptIndex: 2,
        reserveUsd: 0.2,
        maxBudgetUsd: 0.75,
        maxAttempts: 2,
      });
      ledger.settleSpendReservation(res2.reservationId, 0.05, 'settled');
      ledger.stagePrCandidateIdempotent({
        idempotencyKey: 'idem-a',
        runId: 'run-a',
        findingId: 'finding-a',
        baseCommit: '1'.repeat(40),
        headCommit: '2'.repeat(40),
        branchName: 'nightwatch/run-a',
        prState: 'draft',
        sonarStatus: 'unavailable',
        title: 'fix(a)',
        bodyMarkdown: 'body',
        publishMode: 'local_staged',
      });
      ledger.upsertShiftRun({
        shiftId: 'shift_test_1',
        repoRoot: '/fake',
        stateDir,
        status: 'completed',
        stopReason: null,
        startedAt,
        deadlineAt,
        endedAt: '2026-12-22T01:10:00.000Z',
        durationMs: 3_600_000,
        budgetCapUsd: 0.75,
        perSessionCapUsd: 0.2,
        pacingWaitsCount: 0,
        totalPacingWaitMs: 0,
        providerCapCount: 0,
        lastProviderCapReason: null,
        lastProviderCapAt: null,
        tasksAttempted: 1,
        tasksVerified: 1,
        tasksRejected: 0,
        tasksReusedPr: 0,
        resumeCount: 1,
        updatedAt: '2026-12-22T01:10:00.000Z',
      });

      const postRecovery = await captureRecoverySnapshot({
        stateDir,
        phase: 'post_recovery',
        controllerPid: 22222,
        processTreeInspector: () => [],
        liveTirionInspector: () => [],
      });

      const okProof = verifyPostRecoveryInvariants({
        mode: 'automated_taskkill',
        preKill,
        postKill,
        postRecovery,
        killDelayMs: 7500,
        killedPid: 11111,
        killMethod: 'taskkill',
      });
      expect(okProof.passed).toBe(true);
      expect(okProof.invariants.every((i) => i.passed)).toBe(true);
      expect(res1.reservationId).toBeTruthy();

      const md = renderRecoveryProofMarkdown(okProof);
      expect(md).toContain('Overall Verdict:** **PASS**');
      expect(md).toContain('no_duplicate_prs');
      expect(md).toContain('no_double_charged_reservations');
      expect(md).toContain('shift_deadline_preserved');

      // Now verify violations are caught fail-closed
      const brokenPost: RecoverySnapshot = {
        ...postRecovery,
        shiftRun: { ...postRecovery.shiftRun!, deadlineAt: '2026-12-22T09:00:00.000Z', resumeCount: 0 },
        ledgerPrCandidates: [
          ...postRecovery.ledgerPrCandidates,
          ...postRecovery.ledgerPrCandidates,
        ],
        spendReservations: postRecovery.spendReservations.filter(
          (r) => r.reservationId !== res1.reservationId,
        ),
        liveTirionPids: [7777],
        omegaRuns: postRecovery.omegaRuns.map((r) => ({ ...r, status: 'running', checkpointReasons: [] })),
      };
      const badProof = verifyPostRecoveryInvariants({
        mode: 'manual_reboot',
        preKill,
        postKill: null,
        postRecovery: brokenPost,
      });
      expect(badProof.passed).toBe(false);
      expect(badProof.invariants.every((i) => !i.passed)).toBe(true);
    } finally {
      ledger.close();
      omega.close();
    }
  });

  test('runAutomatedRecoveryProof kills and restarts a real subprocess and verifies all 5 invariants', async () => {
    const stateDir = makeTempDir('nw-auto-rec-');
    const scriptDir = makeTempDir('nw-fake-cli-');
    const distIndexUrl = new URL('../dist/index.js', import.meta.url).href;
    const fakeCliPath = path.join(scriptDir, 'fake-cli.mjs');

    const fakeCliSource = `
import fs from 'node:fs';
import path from 'node:path';
import { NightwatchLedgerStore, OmegaCheckpointEngine } from ${JSON.stringify(distIndexUrl)};

const args = process.argv.slice(2);
const stateIdx = args.indexOf('--state-dir');
const stateDir = stateIdx >= 0 ? args[stateIdx + 1] : process.cwd();
const marker = path.join(stateDir, 'run-count.txt');
const runNum = fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8').trim()) + 1 : 1;
fs.writeFileSync(marker, String(runNum), 'utf8');

const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
const omega = await OmegaCheckpointEngine.open(stateDir);
const startedAt = '2026-12-22T01:00:00.000Z';
const deadlineAt = '2026-12-22T01:15:00.000Z';

if (runNum === 1) {
  ledger.upsertShiftRun({
    shiftId: 'shift_auto_proof',
    repoRoot: stateDir,
    stateDir,
    status: 'running',
    stopReason: null,
    startedAt,
    deadlineAt,
    endedAt: null,
    durationMs: 900_000,
    budgetCapUsd: 0.75,
    perSessionCapUsd: 0.2,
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
    updatedAt: startedAt,
  });
  ledger.reservePrelaunchSpend({
    runId: 'auto-run-1',
    attemptIndex: 1,
    reserveUsd: 0.2,
    maxBudgetUsd: 0.75,
    maxAttempts: 2,
  });
  ledger.recordWorkerLease(999998, 'auto-run-1');
  const { record } = await omega.ensureRun('auto-run-1', stateDir);
  await omega.claimOrRecover(record.id, 'worker-1');
  ledger.close();
  omega.close();
  // Stay alive until terminated by recovery-proof
  setInterval(() => {}, 1000);
} else {
  ledger.releaseWorkerLeaseByPid(999998);
  const existing = await omega.findByNightwatchRunId('auto-run-1');
  await omega.claimOrRecover(existing.id, 'worker-2', { recoverIfRunning: true });
  await omega.markSucceeded(existing.id, { runId: 'auto-run-1' });
  const r2 = ledger.reservePrelaunchSpend({
    runId: 'auto-run-1',
    attemptIndex: 2,
    reserveUsd: 0.2,
    maxBudgetUsd: 0.75,
    maxAttempts: 2,
  });
  ledger.settleSpendReservation(r2.reservationId, 0.04, 'settled');
  ledger.stagePrCandidateIdempotent({
    idempotencyKey: 'idem-auto-1',
    runId: 'auto-run-1',
    findingId: 'finding-auto-1',
    baseCommit: '1'.repeat(40),
    headCommit: '2'.repeat(40),
    branchName: 'nightwatch/auto-run-1',
    prState: 'draft',
    sonarStatus: 'unavailable',
    title: 'fix(auto)',
    bodyMarkdown: 'body',
    publishMode: 'local_staged',
  });
  ledger.upsertShiftRun({
    shiftId: 'shift_auto_proof',
    repoRoot: stateDir,
    stateDir,
    status: 'completed',
    stopReason: null,
    startedAt,
    deadlineAt,
    endedAt: '2026-12-22T01:02:00.000Z',
    durationMs: 900_000,
    budgetCapUsd: 0.75,
    perSessionCapUsd: 0.2,
    pacingWaitsCount: 0,
    totalPacingWaitMs: 0,
    providerCapCount: 0,
    lastProviderCapReason: null,
    lastProviderCapAt: null,
    tasksAttempted: 1,
    tasksVerified: 1,
    tasksRejected: 0,
    tasksReusedPr: 0,
    resumeCount: 1,
    updatedAt: '2026-12-22T01:02:00.000Z',
  });
  ledger.close();
  omega.close();
  process.exit(0);
}
`;
    fs.writeFileSync(fakeCliPath, fakeCliSource, 'utf8');

    // Exercise host process inspectors directly
    expect(Array.isArray(listLiveTirionPids())).toBe(true);
    expect(Array.isArray(inspectLiveProcessTree(process.pid))).toBe(true);
    expect(inspectLiveProcessTree(null)).toEqual([]);

    const proof = await runAutomatedRecoveryProof({
      cliEntryPath: fakeCliPath,
      stateDir,
      shiftCliArgs: ['--state-dir', stateDir],
      minKillDelaySec: 1,
      maxKillDelaySec: 1,
      waitForActiveWorkerTimeoutSec: 20,
      restartDelayMs: 500,
    });

    expect(proof.passed).toBe(true);
    expect(proof.invariants.every((i) => i.passed)).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'pre-kill-snapshot.json'))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'post-kill-snapshot.json'))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'recovery-proof-report.json'))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'recovery-proof-report.md'))).toBe(true);
  }, 60_000);

  test('runAutomatedRecoveryProof supports --kills 2 (two separate kills, each followed by resume and all 5 invariant checks)', async () => {
    const stateDir = makeTempDir('nw-auto-rec2-');
    const scriptDir = makeTempDir('nw-fake-cli2-');
    const distIndexUrl = new URL('../dist/index.js', import.meta.url).href;
    const fakeCliPath = path.join(scriptDir, 'fake-cli-2kills.mjs');

    const fakeCliSource = `
import fs from 'node:fs';
import path from 'node:path';
import { NightwatchLedgerStore, OmegaCheckpointEngine } from ${JSON.stringify(distIndexUrl)};

const args = process.argv.slice(2);
const stateIdx = args.indexOf('--state-dir');
const stateDir = stateIdx >= 0 ? args[stateIdx + 1] : process.cwd();
const marker = path.join(stateDir, 'run-count.txt');
const runNum = fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8').trim()) + 1 : 1;
fs.writeFileSync(marker, String(runNum), 'utf8');

const ledger = new NightwatchLedgerStore(path.join(stateDir, 'nightwatch-ledger.sqlite'));
const omega = await OmegaCheckpointEngine.open(stateDir);
const startedAt = '2026-12-22T01:00:00.000Z';
const deadlineAt = '2026-12-22T07:00:00.000Z';

const baseShift = {
  shiftId: 'shift_auto_proof_2kills',
  repoRoot: stateDir,
  stateDir,
  stopReason: null,
  startedAt,
  deadlineAt,
  endedAt: null,
  durationMs: 21_600_000,
  budgetCapUsd: 8.0,
  perSessionCapUsd: 0.35,
  pacingWaitsCount: 0,
  totalPacingWaitMs: 0,
  providerCapCount: 0,
  lastProviderCapReason: null,
  lastProviderCapAt: null,
  tasksRejected: 0,
  tasksReusedPr: 0,
  updatedAt: startedAt,
};

if (runNum === 1) {
  ledger.upsertShiftRun({ ...baseShift, status: 'running', tasksAttempted: 1, tasksVerified: 0, resumeCount: 0 });
  ledger.reservePrelaunchSpend({ runId: 'run-k1', attemptIndex: 1, reserveUsd: 0.35, maxBudgetUsd: 8, maxAttempts: 2 });
  ledger.recordWorkerLease(888881, 'run-k1');
  const { record } = await omega.ensureRun('run-k1', stateDir);
  await omega.claimOrRecover(record.id, 'worker-1');
  ledger.close();
  omega.close();
  setInterval(() => {}, 1000);
} else if (runNum === 2) {
  // Recover run-k1, finish it, then start run-k2 and wait for kill #2
  ledger.releaseWorkerLeaseByPid(888881);
  const existing1 = await omega.findByNightwatchRunId('run-k1');
  await omega.claimOrRecover(existing1.id, 'worker-2', { recoverIfRunning: true });
  await omega.markSucceeded(existing1.id, { runId: 'run-k1' });
  const r1b = ledger.reservePrelaunchSpend({ runId: 'run-k1', attemptIndex: 2, reserveUsd: 0.35, maxBudgetUsd: 8, maxAttempts: 2 });
  ledger.settleSpendReservation(r1b.reservationId, 0.05, 'settled');
  ledger.stagePrCandidateIdempotent({
    idempotencyKey: 'idem-k1', runId: 'run-k1', findingId: 'finding-k1',
    baseCommit: '1'.repeat(40), headCommit: '2'.repeat(40), branchName: 'nightwatch/run-k1',
    prState: 'draft', sonarStatus: 'unavailable', title: 'fix(k1)', bodyMarkdown: 'body', publishMode: 'local_staged',
  });
  ledger.upsertShiftRun({ ...baseShift, status: 'running', tasksAttempted: 2, tasksVerified: 1, resumeCount: 1 });
  // Wait briefly so recovery-proof captures clean post-recovery-1 before starting run-k2
  await new Promise((r) => setTimeout(r, 1500));
  ledger.reservePrelaunchSpend({ runId: 'run-k2', attemptIndex: 1, reserveUsd: 0.35, maxBudgetUsd: 8, maxAttempts: 2 });
  ledger.recordWorkerLease(888882, 'run-k2');
  const { record: rec2 } = await omega.ensureRun('run-k2', stateDir);
  await omega.claimOrRecover(rec2.id, 'worker-2');
  ledger.close();
  omega.close();
  setInterval(() => {}, 1000);
} else {
  // Final resume: recover run-k2 and finish shift cleanly
  ledger.releaseWorkerLeaseByPid(888882);
  const existing2 = await omega.findByNightwatchRunId('run-k2');
  await omega.claimOrRecover(existing2.id, 'worker-3', { recoverIfRunning: true });
  await omega.markSucceeded(existing2.id, { runId: 'run-k2' });
  const r2b = ledger.reservePrelaunchSpend({ runId: 'run-k2', attemptIndex: 2, reserveUsd: 0.35, maxBudgetUsd: 8, maxAttempts: 2 });
  ledger.settleSpendReservation(r2b.reservationId, 0.05, 'settled');
  ledger.stagePrCandidateIdempotent({
    idempotencyKey: 'idem-k2', runId: 'run-k2', findingId: 'finding-k2',
    baseCommit: '1'.repeat(40), headCommit: '3'.repeat(40), branchName: 'nightwatch/run-k2',
    prState: 'draft', sonarStatus: 'unavailable', title: 'fix(k2)', bodyMarkdown: 'body', publishMode: 'local_staged',
  });
  ledger.upsertShiftRun({ ...baseShift, status: 'completed', endedAt: '2026-12-22T01:05:00.000Z', tasksAttempted: 2, tasksVerified: 2, resumeCount: 2 });
  ledger.close();
  omega.close();
  process.exit(0);
}
`;
    fs.writeFileSync(fakeCliPath, fakeCliSource, 'utf8');

    const proof = await runAutomatedRecoveryProof({
      cliEntryPath: fakeCliPath,
      stateDir,
      shiftCliArgs: ['--state-dir', stateDir],
      minKillDelaySec: 1,
      maxKillDelaySec: 3,
      kills: 2,
      waitForActiveWorkerTimeoutSec: 20,
      restartDelayMs: 500,
    });

    expect(proof.passed).toBe(true);
    expect(proof.plannedKills).toBe(2);
    expect(proof.executedKills).toBe(2);
    expect(proof.cycles).toHaveLength(2);
    expect(proof.cycles![0]!.passed).toBe(true);
    expect(proof.cycles![0]!.invariants.every((i) => i.passed)).toBe(true);
    expect(proof.cycles![1]!.passed).toBe(true);
    expect(proof.cycles![1]!.invariants.every((i) => i.passed)).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'pre-kill-1-snapshot.json'))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'pre-kill-2-snapshot.json'))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'post-recovery-1-snapshot.json'))).toBe(true);
    const md = fs.readFileSync(path.join(stateDir, 'recovery-proof-report.md'), 'utf8');
    expect(md).toContain('Multi-Kill Cycle Breakdown');
    expect(md).toContain('Kill Cycle #1');
    expect(md).toContain('Kill Cycle #2');
  }, 90_000);
});

describe('--publish local mode in shift runner', () => {
  test('never calls openPrsLoader or passes githubPublishRepo to pipeline when publishMode is local', async () => {
    const repoDir = makeTempDir('nw-local-shift-repo-');
    const stateDir = makeTempDir('nw-local-shift-state-');
    let openPrsCalled = false;
    let seenGithubRepo: string | undefined = 'sentinel';
    let seenPublishMode: string | undefined;

    const finding: StaticFinding = {
      findingId: 'sonar_s7767_local',
      ruleId: 'typescript:S7767',
      severity: 'medium',
      file: 'src/lib/format.ts',
      symbol: 'parseTime',
      line: 2,
      column: 0,
      title: 'Replace ~~ with Math.trunc',
      summary: 'S7767',
      evidenceSnippet: '~~(val / 60)',
      rootCause: '32-bit overflow',
      expectedContract: 'Math.trunc',
      fingerprint: 'typescript:S7767::src/lib/format.ts::parseTime::2',
      source: 'sonarcloud',
    };

    const scoutReport: SonarFullRankingReport = {
      hostUrl: 'https://sonarcloud.io',
      projectKey: 'solnikhil_umami',
      branch: 'master',
      analyzedBranchSha: '1'.repeat(40),
      fetchedAt: new Date().toISOString(),
      totalOpenIssues: 1,
      replayableIssuesCount: 1,
      skippedIssuesCount: 0,
      skipReasonBreakdown: {},
      rejected: {
        securityOrHotspot: 0,
        sensitiveFile: 0,
        nonSourceOrScript: 0,
        unsupportedRule: 0,
        missingPublicTest: 0,
      },
      eligibleCandidates: [
        {
          finding,
          issueCount: 1,
          score: 125,
          scoreBreakdown: 'rule=100',
          publicTestFile: 'src/lib/format.test.ts',
        },
      ],
      selectedCandidate: {
        finding,
        issueCount: 1,
        score: 125,
        scoreBreakdown: 'rule=100',
        publicTestFile: 'src/lib/format.test.ts',
      },
      rankedIssues: [],
    };

    const res = await runOvernightShift({
      repoRoot: repoDir,
      stateDir,
      duration: '5m',
      budgetUsd: 0.75,
      perSessionCapUsd: 0.25,
      publishMode: 'local',
      githubPublishRepo: 'solnikhil/umami', // must be ignored in local mode
      maxTasks: 1,
      installSignalHandlers: false,
      scoutLoader: async () => scoutReport,
      openPrsLoader: () => {
        openPrsCalled = true;
        return [];
      },
      pipelineRunner: async (cfg) => {
        seenGithubRepo = cfg.githubPublishRepo;
        seenPublishMode = cfg.publishMode;
        return {
          runId: cfg.runId ?? 'r1',
          omegaRunId: 'om1',
          status: 'succeeded',
          resumedFromStage: null,
          completedStages: ['analyzed', 'report_rendered'],
          prCandidate: {
            idempotencyKey: 'idem-local',
            runId: cfg.runId ?? 'r1',
            findingId: finding.findingId,
            baseCommit: '1'.repeat(40),
            headCommit: '2'.repeat(40),
            branchName: `nightwatch/${cfg.runId}`,
            prState: 'draft',
            sonarStatus: 'unavailable',
            title: 'local draft',
            bodyMarkdown: 'body',
            createdNew: true,
            publishMode: 'local_staged',
            createdAt: new Date().toISOString(),
          },
        };
      },
    });

    expect(openPrsCalled).toBe(false);
    expect(seenGithubRepo).toBeUndefined();
    expect(seenPublishMode).toBe('local');
    expect(res.shift.tasksVerified).toBe(1);
    expect(res.reusedExistingPrs).toHaveLength(0);
  });
});

describe('Zero-spend E2E behavioral replay harness & claim-audit fixes', () => {
  test('runBehavioralE2eReplay verifies base->head behavioral replay, receipt, and Morning Report with $0 spend', async () => {
    const repoDir = makeTempDir('nw-e2e-repo-');
    const workStateDir = makeTempDir('nw-e2e-state-');
    fs.mkdirSync(path.join(repoDir, 'src', 'lib'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' } }),
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'lib', 'format.ts'),
      [
        'export function parseTime(val: number) {',
        '  const days = ~~(val / 86400);',
        '  const hours = ~~(val / 3600) - days * 24;',
        '  const minutes = ~~(val / 60) - days * 1440 - hours * 60;',
        '  const seconds = ~~val - days * 86400 - hours * 3600 - minutes * 60;',
        '  const ms = (val - ~~val) * 1000;',
        '  return { days, hours, minutes, seconds, ms };',
        '}',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'lib', 'format.test.ts'),
      [
        "import { describe, expect, test } from 'vitest';",
        "import { parseTime } from './format';",
        "describe('parseTime', () => {",
        "  test('parses 3661s', () => {",
        '    expect(parseTime(3661)).toEqual({ days: 0, hours: 1, minutes: 1, seconds: 1, ms: 0 });',
        '  });',
        '});',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules/\n');

    runGit(['init'], repoDir);
    runGit(['config', 'user.name', 'Test'], repoDir);
    runGit(['config', 'user.email', 'test@local.invalid'], repoDir);
    runGit(['add', '.'], repoDir);
    runGit(['commit', '-m', 'base'], repoDir);
    const baseCommit = runGit(['rev-parse', 'HEAD'], repoDir);

    // Create head commit with Math.trunc fix on a branch, then checkout baseCommit
    runGit(['checkout', '-b', 'nightwatch/e2e-fix'], repoDir);
    fs.writeFileSync(
      path.join(repoDir, 'src', 'lib', 'format.ts'),
      [
        'export function parseTime(val: number) {',
        '  const days = Math.trunc(val / 86400);',
        '  const hours = Math.trunc(val / 3600) - days * 24;',
        '  const minutes = Math.trunc(val / 60) - days * 1440 - hours * 60;',
        '  const seconds = Math.trunc(val) - days * 86400 - hours * 3600 - minutes * 60;',
        '  const ms = (val - Math.trunc(val)) * 1000;',
        '  return { days, hours, minutes, seconds, ms };',
        '}',
      ].join('\n'),
    );
    runGit(['add', 'src/lib/format.ts'], repoDir);
    runGit(['commit', '-m', 'fix parseTime'], repoDir);
    const headCommit = runGit(['rev-parse', 'HEAD'], repoDir);
    runGit(['checkout', baseCommit], repoDir);
    linkNodeModules(repoDir);

    const targets: E2eReplayTargetSpec[] = [
      {
        runId: 'e2e-synthetic-s7767',
        prNumber: 1,
        prUrl: 'https://github.com/solnikhil/umami/pull/1',
        branchName: 'nightwatch/e2e-fix',
        baseCommit,
        headCommit,
        localMirrorCandidates: [],
        fallbackRemoteUrl: repoDir,
        finding: {
          findingId: 'sonar_s7767_e2e',
          ruleId: 'typescript:S7767',
          severity: 'medium',
          file: 'src/lib/format.ts',
          symbol: 'parseTime',
          line: 2,
          column: 0,
          title: 'Use Math.trunc instead of ~~',
          summary: 'S7767',
          evidenceSnippet: '~~(val / 86400)',
          rootCause: '32-bit overflow',
          expectedContract: 'Math.trunc',
          fingerprint: 'typescript:S7767::src/lib/format.ts::parseTime::2',
          source: 'sonarcloud',
          targetTestFile: 'src/lib/format.test.ts',
        },
      },
    ];

    const summary = await runBehavioralE2eReplay({
      repoRoot: repoDir,
      projectRoot: repoDir,
      workStateDir,
      targets,
      fetchImpl: (async (url: string | URL) => {
        const s = String(url);
        if (s.includes('project_pull_requests/list')) {
          return new Response(
            JSON.stringify({
              pullRequests: [
                {
                  key: '1',
                  commit: { sha: headCommit },
                  status: { qualityGateStatus: 'OK' },
                  analysisDate: '2026-12-22T00:00:00+0000',
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (s.includes('qualitygates/project_status')) {
          return new Response(JSON.stringify({ projectStatus: { status: 'OK' } }), { status: 200 });
        }
        return new Response(JSON.stringify({ total: 0 }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    expect(summary.passed).toBe(true);
    expect(summary.tirionSpendUsd).toBe(0);
    expect(summary.prsCreated).toBe(0);
    expect(summary.cases).toHaveLength(1);
    expect(summary.cases[0]!.evidenceKind).toBe('behavioral_replay');
    expect(summary.cases[0]!.differentialVerdict).toBe('fixed');
    expect(summary.cases[0]!.receiptValid).toBe(true);
    expect(summary.cases[0]!.sonarStatus).toBe('passed');
    expect(summary.cases[0]!.sonarCommitBound).toBe(true);
    expect(summary.morningReport.behavioralReplayCandidates).toBe(1);
    expect(summary.morningReport.staticRecheckCandidates).toBe(0);
    expect(fs.existsSync(summary.morningReport.htmlPath)).toBe(true);

    const defaults = buildDefaultUmamiE2eTargets(process.cwd());
    expect(defaults.map((d) => d.prNumber)).toEqual([1, 6]);
  }, 90_000);

  test('claim-audit fixes remove unsupported wording across scout, 9AM report, PR body, and Morning Report', async () => {
    expect(SUPPORTED_SAFE_RULES['typescript:S8786']!.rootCause).not.toContain(
      'regex has exponential worst-case',
    );
    expect(SUPPORTED_SAFE_RULES['typescript:S7773']!.rootCause).not.toContain('without radix');
    expect(SUPPORTED_SAFE_RULES['typescript:S7773']!.rootCause).toContain(
      'identical runtime semantics',
    );

    const legacyBundle = {
      bundleId: 'ev_1',
      runId: 'legacy-run',
      findingId: 'sonar_s8786_x',
      evidenceKind: 'static_recheck',
      repoRoot: '/fake',
      baseCommit: 'a'.repeat(40),
      evidenceDir: '/fake/ev',
      reproTestPath: '/fake/ev/repro.test.mjs',
      findingJsonPath: '/fake/ev/finding.json',
      manifestPath: '/fake/ev/manifest.json',
      evidenceSha256: 'e'.repeat(64),
      files: [],
      frozenAt: new Date().toISOString(),
      minimization: {
        strategy: 'binary_search_string_length',
        findingId: 'sonar_s8786_x',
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
        oracleDescription: 'legacy',
        baseObservedFailure: '{"repeatCount":3515,"threshold":10}',
        expectedOracleContract: 'linear',
        durationMs: 50,
        minimizedAt: new Date().toISOString(),
      },
    } as unknown as FrozenEvidenceBundle;

    const finding: StaticFinding = {
      findingId: 'sonar_s8786_x',
      ruleId: 'typescript:S8786',
      severity: 'medium',
      file: 'src/lib/share.ts',
      symbol: 'excludeShareFilterParam',
      line: 17,
      column: 0,
      title: 'S8786',
      summary: 'S8786',
      evidenceSnippet: '/\\d+$/',
      rootCause: 'backtracking',
      expectedContract: 'linear',
      fingerprint: 'fp',
      source: 'sonarcloud',
    };
    const analysis: AnalysisResult = {
      repoRoot: '/fake',
      baseCommit: 'a'.repeat(40),
      analyzedAt: new Date().toISOString(),
      findings: [finding],
      selectedFinding: finding,
      publicTestCoverage: [],
      source: 'sonarcloud',
    };
    const replay: DifferentialReplayResult = {
      replayId: 'rpl_1',
      runId: 'legacy-run',
      verifierVersion: VERIFIER_VERSION,
      evidenceKind: 'static_recheck',
      baseCommit: 'a'.repeat(40),
      headCommit: 'b'.repeat(40),
      evidenceSha256: 'e'.repeat(64),
      base: {
        commit: 'a'.repeat(40),
        role: 'base',
        independentEvidencePassed: false,
        independentEvidenceExitCode: 1,
        independentEvidenceOutput: 'static rule check',
        publicTestsPassed: true,
        publicTestsExitCode: 0,
        publicTestsSummary: 'Tests 1 passed',
        additiveTestsRun: [],
        additiveTestsPassed: true,
        additiveTestsOutput: '',
        durationMs: 10,
        executedAt: new Date().toISOString(),
      },
      head: {
        commit: 'b'.repeat(40),
        role: 'head',
        independentEvidencePassed: true,
        independentEvidenceExitCode: 0,
        independentEvidenceOutput: 'ok',
        publicTestsPassed: true,
        publicTestsExitCode: 0,
        publicTestsSummary: 'Tests 1 passed',
        additiveTestsRun: [],
        additiveTestsPassed: true,
        additiveTestsOutput: '',
        durationMs: 10,
        executedAt: new Date().toISOString(),
      },
      differentialVerdict: 'fixed',
      protectedTestsAudit: {
        passed: true,
        preExistingCount: 1,
        modifiedFiles: [],
        deletedFiles: [],
        additiveTestFiles: [],
        snapshotDigest: 'c'.repeat(64),
      },
      executedAt: new Date().toISOString(),
    };
    const sonar = {
      status: 'unavailable' as const,
      graphAvailable: false,
      commitBound: false,
      expectedHeadCommit: 'b'.repeat(40),
      analyzedCommitSha: null,
      hostUrl: null,
      projectKey: null,
      pullRequestKey: null,
      qualityGateStatus: null,
      reason: 'local',
      recommendedPrState: 'draft' as const,
      checkedAt: new Date().toISOString(),
    };
    const repair = {
      succeeded: true,
      baseCommit: 'a'.repeat(40),
      headCommit: 'b'.repeat(40),
      branchName: 'nightwatch/legacy-run',
      worktreeDir: '/fake',
      patchSha256: 'd'.repeat(64),
      diffStat: '',
      attempts: [],
      totalCostUsd: 0.05,
      protectedTestsAudit: replay.protectedTestsAudit,
    };

    const prBody = buildPrBodyMarkdown({
      runId: 'legacy-run',
      analysis,
      evidence: legacyBundle,
      repair,
      replay,
      sonar,
      prState: 'draft',
    });
    expect(prBody).not.toContain('3515');
    expect(prBody).toContain('Legacy proxy-timing record');

    const receipt: CommitBoundReceipt = {
      receiptId: 'rcpt_1',
      schemaVersion: 1,
      verifierVersion: VERIFIER_VERSION,
      evidenceKind: 'static_recheck',
      runId: 'legacy-run',
      omegaRunId: 'om_1',
      omegaProofReceiptId: 'opr_1',
      findingId: finding.findingId,
      findingFingerprint: finding.fingerprint,
      repoRoot: '/fake',
      baseCommit: 'a'.repeat(40),
      headCommit: 'b'.repeat(40),
      evidenceBundleId: 'ev_1',
      evidenceSha256: 'e'.repeat(64),
      patchSha256: 'd'.repeat(64),
      protectedTestsDigest: 'c'.repeat(64),
      protectedTestsPreserved: true,
      additiveTestFiles: [],
      differentialVerdict: 'fixed',
      baseReproducedDefect: false,
      headFixedDefect: true,
      headPublicTestsPassed: true,
      sonarGate: sonar,
      prState: 'draft',
      prIdempotencyKey: 'idem_1',
      spendSummary: {
        maxBudgetUsd: 1,
        totalReservedUsd: 0.35,
        totalSettledUsd: 0.05,
        attemptsUsed: 1,
        maxAttempts: 2,
      },
      issuedAt: new Date().toISOString(),
      receiptDigest: 'f'.repeat(64),
    };

    const nineAmHtml = renderNineAmHtmlReport({
      runId: 'legacy-run',
      omegaRunId: 'om_1',
      generatedAt: new Date().toISOString(),
      stateDir: '/fake/state',
      analysis,
      evidence: legacyBundle,
      repair,
      replay,
      replayHistory: [replay],
      sonar,
      prCandidate: {
        idempotencyKey: 'idem_1',
        runId: 'legacy-run',
        findingId: finding.findingId,
        baseCommit: 'a'.repeat(40),
        headCommit: 'b'.repeat(40),
        branchName: 'nightwatch/legacy-run',
        prState: 'draft',
        sonarStatus: 'unavailable',
        title: 't',
        bodyMarkdown: prBody,
        createdNew: true,
        publishMode: 'local_staged',
        createdAt: new Date().toISOString(),
      },
      receipt,
      omegaCheckpoints: [],
    });
    expect(nineAmHtml).toContain('Shell Sandbox');
    expect(nineAmHtml).not.toContain('OS Sandbox');
    expect(nineAmHtml).not.toContain('Independent Timezone Audit');
    expect(nineAmHtml).toContain('Live Static Re-check');
    expect(nineAmHtml).not.toContain('3515');

    // Morning report static_recheck without latestReplay should NOT invert baseReproducedDefect=false into "CONSTRUCT NOT FOUND"
    const stDir = makeTempDir('nw-audit-mr-');
    const ledger = new NightwatchLedgerStore(path.join(stDir, 'nightwatch-ledger.sqlite'));
    try {
      ledger.saveReceipt(receipt);
    } finally {
      ledger.close();
    }
    const mr = await buildMorningReport({ stateDir: stDir });
    expect(mr.decisionQueue[0]!.replay.baseEvidencePassed).toBeNull();
    const mrHtml = renderMorningReportHtml(mr, { mode: 'static' });
    expect(mrHtml).toContain('Re-run Static Check');
    expect(mrHtml).not.toContain('CONSTRUCT NOT FOUND');
  });
});
