import { execFileSync, spawn } from 'node:child_process';
import { resolveExecutable } from '../src/index.js';
import { runToolChain } from './tool-chain.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  BudgetExceededError,
  NightwatchLedgerStore,
  OmegaCheckpointEngine,
  ProcessTreeRegistry,
  WorkerIsolationError,
  analyzeUmamiRepository,
  assertEvidenceOutsideWorktree,
  assertWorkerEnvFailClosed,
  buildIsolatedWorkerEnv,
  evaluateCandidateReadiness,
  evaluateSonarPrCandidateGate,
  isProcessAlive,
  snapshotProtectedTests,
  startReportServer,
  terminateProcessTree,
  verifyCommitBoundReceipt,
  verifyProtectedTestsIntegrity,
} from '../src/index.js';

const UMAMI_REF = path.resolve(process.cwd(), '..', 'umami-reference');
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
      // ignore locked files on Windows cleanup
    }
  }
});

describe('Worker isolation & fail-closed security', () => {
  test('strips controller-only publishing credentials and rejects forbidden keys/values fail-closed', () => {
    const fakeEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      TEMP: process.env.TEMP,
      GH_TOKEN: 'ghp_123456789012345678901234567890123456',
      GITHUB_TOKEN: 'github_pat_123456789012345678901234567890',
      SONAR_TOKEN: 'squ_123456789012345678901234567890123456',
      NPM_TOKEN: 'npm_123456789012345678901234567890123456',
      DATABASE_URL: 'postgres://user:pass@localhost/db',
      APP_SECRET: 'super-secret-value',
    };

    const isolated = buildIsolatedWorkerEnv(fakeEnv, {
      TIRION_BUILD_PROVIDER_PROFILE: 'claude_code',
    });

    expect(isolated.GH_TOKEN).toBeUndefined();
    expect(isolated.GITHUB_TOKEN).toBeUndefined();
    expect(isolated.SONAR_TOKEN).toBeUndefined();
    expect(isolated.NPM_TOKEN).toBeUndefined();
    expect(isolated.DATABASE_URL).toBeUndefined();
    expect(isolated.APP_SECRET).toBeUndefined();
    expect(isolated.TZ).toBe('UTC');
    expect(isolated.TIRION_BUILD_PROVIDER_PROFILE).toBe('claude_code');

    expect(() =>
      assertWorkerEnvFailClosed({ ...isolated, SONAR_TOKEN: 'anything' }),
    ).toThrow(WorkerIsolationError);

    expect(() =>
      assertWorkerEnvFailClosed({
        ...isolated,
        TERM: 'ghp_123456789012345678901234567890123456',
      }),
    ).toThrow(WorkerIsolationError);
  });

  test('enforces frozen evidence strictly outside editable worktree', () => {
    const root = makeTempDir('nw-iso-');
    const worktree = path.join(root, 'worktrees', 'run-1');
    const insideEvidence = path.join(worktree, 'evidence');
    const outsideEvidence = path.join(root, 'evidence', 'ev-1');

    expect(() => assertEvidenceOutsideWorktree(insideEvidence, worktree)).toThrow(
      WorkerIsolationError,
    );
    expect(() => assertEvidenceOutsideWorktree(outsideEvidence, worktree)).not.toThrow();
  });

  test('protects pre-existing tests fail-closed while allowing additive tests', () => {
    const wt = makeTempDir('nw-prot-');
    fs.mkdirSync(path.join(wt, 'src', 'lib'), { recursive: true });
    const existingTest = path.join(wt, 'src', 'lib', 'date.test.ts');
    fs.writeFileSync(existingTest, 'test("existing", () => {});\n', 'utf8');

    const snapshot = snapshotProtectedTests(wt);

    // Adding a new test file MUST be allowed
    const additiveTest = path.join(wt, 'src', 'lib', 'date.additive.test.ts');
    fs.writeFileSync(additiveTest, 'test("additive", () => {});\n', 'utf8');

    const auditAdditive = verifyProtectedTestsIntegrity(wt, snapshot);
    expect(auditAdditive.passed).toBe(true);
    expect(auditAdditive.modifiedFiles).toEqual([]);
    expect(auditAdditive.deletedFiles).toEqual([]);
    expect(auditAdditive.additiveTestFiles).toEqual(['src/lib/date.additive.test.ts']);

    // Modifying a pre-existing test file MUST fail closed
    fs.writeFileSync(existingTest, 'test("tampered", () => {});\n', 'utf8');
    const auditTampered = verifyProtectedTestsIntegrity(wt, snapshot);
    expect(auditTampered.passed).toBe(false);
    expect(auditTampered.modifiedFiles).toEqual(['src/lib/date.test.ts']);
  });
});

describe('SQLite WAL ledger, prelaunch reservations, and idempotent PR staging', () => {
  test('uses SQLite WAL, enforces prelaunch budget & maxAttempts, and prevents duplicate PRs', () => {
    const dir = makeTempDir('nw-ledger-');
    const ledger = new NightwatchLedgerStore(path.join(dir, 'ledger.sqlite'));

    try {
      expect(ledger.getJournalMode().toLowerCase()).toBe('wal');

      const r1 = ledger.reservePrelaunchSpend({
        runId: 'run-budget',
        attemptIndex: 1,
        reserveUsd: 0.4,
        maxBudgetUsd: 0.75,
        maxAttempts: 2,
      });
      expect(r1.status).toBe('reserved');

      // Second attempt exceeding remaining budget ($0.35 available) must be rejected before launch
      expect(() =>
        ledger.reservePrelaunchSpend({
          runId: 'run-budget',
          attemptIndex: 2,
          reserveUsd: 0.5,
          maxBudgetUsd: 0.75,
          maxAttempts: 2,
        }),
      ).toThrow(BudgetExceededError);

      // Settle attempt 1 at $0.10 -> $0.65 now available
      ledger.settleSpendReservation(r1.reservationId, 0.1, 'settled');
      const r2 = ledger.reservePrelaunchSpend({
        runId: 'run-budget',
        attemptIndex: 2,
        reserveUsd: 0.4,
        maxBudgetUsd: 0.75,
        maxAttempts: 2,
      });
      expect(r2.status).toBe('reserved');
      ledger.settleSpendReservation(r2.reservationId, 0.12, 'settled');

      // Attempt 3 violates bounded maxAttempts=2
      expect(() =>
        ledger.reservePrelaunchSpend({
          runId: 'run-budget',
          attemptIndex: 3,
          reserveUsd: 0.05,
          maxBudgetUsd: 10.0,
          maxAttempts: 2,
        }),
      ).toThrow(BudgetExceededError);

      // Idempotent PR staging prevents duplicates
      const pr1 = ledger.stagePrCandidateIdempotent({
        idempotencyKey: 'idem-key-1',
        runId: 'run-budget',
        findingId: 'UMAMI-DATE-001',
        baseCommit: 'aaaa',
        headCommit: 'bbbb',
        branchName: 'nightwatch/run-budget',
        prState: 'draft',
        sonarStatus: 'unavailable',
        title: 'fix(date)',
        bodyMarkdown: 'body',
      });
      expect(pr1.createdNew).toBe(true);

      const pr2 = ledger.stagePrCandidateIdempotent({
        idempotencyKey: 'idem-key-1',
        runId: 'run-budget-resumed',
        findingId: 'UMAMI-DATE-001',
        baseCommit: 'aaaa',
        headCommit: 'bbbb',
        branchName: 'nightwatch/run-budget',
        prState: 'draft',
        sonarStatus: 'unavailable',
        title: 'fix(date)',
        bodyMarkdown: 'body',
      });
      expect(pr2.createdNew).toBe(false);
      const revised = ledger.stagePrCandidateIdempotent({...pr2,headCommit:'cccc',runId:'next'});
      expect(revised.createdNew).toBe(false);
      expect(ledger.listPrCandidates()[0].headCommit).toBe('cccc');
      expect(ledger.listPrCandidates()).toHaveLength(1);
    } finally {
      ledger.close();
    }
  });
});

describe('Sonar PR candidate analysis graph gate (fail-closed)', () => {
  test('stays draft when Sonar config or PR analysis graph is unavailable', async () => {
    const res = await evaluateSonarPrCandidateGate({
      hostUrl: '',
      projectKey: '',
      token: '',
    });
    expect(res.status).toBe('not_checked');
    expect(res.graphAvailable).toBe(false);
    expect(res.recommendedPrState).toBe('draft');
  });

  test('stays draft on HTTP 503, NONE, or unbound OK; ready only on commit-bound OK', async () => {
    const unavailable = await evaluateSonarPrCandidateGate({
      hostUrl: 'https://sonar.example.invalid',
      projectKey: 'umami',
      token: 'test-token',
      pullRequestKey: '42',
      expectedHeadCommit: 'abc123head',
      fetchImpl: async () => new Response('service unavailable', { status: 503 }),
    });
    expect(unavailable.status).toBe('not_checked');
    expect(unavailable.recommendedPrState).toBe('draft');

    // Unbound OK (missing revision / mismatched commit SHA) MUST stay draft!
    const unboundOk = await evaluateSonarPrCandidateGate({
      hostUrl: 'https://sonar.example.invalid',
      projectKey: 'umami',
      token: 'test-token',
      pullRequestKey: '42',
      expectedHeadCommit: 'abc123head',
      fetchImpl: async () =>
        new Response(JSON.stringify({ projectStatus: { status: 'OK' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    expect(unboundOk.commitBound).toBe(false);
    expect(unboundOk.recommendedPrState).toBe('draft');

    // Commit-bound OK matches expectedHeadCommit -> ready
    const boundOk = await evaluateSonarPrCandidateGate({
      hostUrl: 'https://sonar.example.invalid',
      projectKey: 'umami',
      token: 'test-token',
      pullRequestKey: '42',
      expectedHeadCommit: 'abc123head',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ projectStatus: { status: 'OK' }, revision: 'abc123head' }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
    });
    expect(boundOk.status).toBe('passed');
    expect(boundOk.graphAvailable).toBe(true);
    expect(boundOk.commitBound).toBe(true);
    expect(boundOk.recommendedPrState).toBe('ready');

    // Readiness evaluator refuses readiness on failed replay or stale candidate
    const dummyCheck = {
      commit: 'base1',
      role: 'base' as const,
      independentEvidencePassed: false,
      independentEvidenceExitCode: 1,
      independentEvidenceOutput: '',
      publicTestsPassed: true,
      publicTestsExitCode: 0,
      publicTestsSummary: '',
      additiveTestsRun: [],
      additiveTestsPassed: true,
      additiveTestsOutput: '',
      durationMs: 1,
      executedAt: new Date().toISOString(),
    };
    const baseReplay = {
      replayId: 'r1',
      runId: 'run1',
      verifierVersion: 'nightwatch-replay/0.1.0',
      baseCommit: 'base1',
      headCommit: 'abc123head',
      evidenceSha256: 'evhash',
      base: dummyCheck,
      head: { ...dummyCheck, commit: 'abc123head', role: 'head' as const, independentEvidencePassed: true },
      differentialVerdict: 'fixed' as const,
      protectedTestsAudit: {
        passed: true,
        preExistingCount: 1,
        modifiedFiles: [],
        deletedFiles: [],
        additiveTestFiles: [],
        snapshotDigest: 'd1',
      },
      executedAt: new Date().toISOString(),
    };

    const failedReplayEval = evaluateCandidateReadiness({
      replay: { ...baseReplay, differentialVerdict: 'unfixed' },
      sonar: boundOk,
      baseCommit: 'base1',
      headCommit: 'abc123head',
    });
    expect(failedReplayEval.ready).toBe(false);
    expect(failedReplayEval.prState).toBe('draft');

    const staleEval = evaluateCandidateReadiness({
      replay: baseReplay,
      sonar: boundOk,
      baseCommit: 'base1',
      headCommit: 'abc123head',
      currentRepoHeadCommit: 'base2_drifted',
    });
    expect(staleEval.ready).toBe(false);
    expect(staleEval.prState).toBe('draft');
    expect(staleEval.blockers.some((b) => b.includes('Stale candidate'))).toBe(true);
  });
});

describe('Windows process-tree cleanup', () => {
  test('terminates a real multi-level parent + grandchild Node process tree cleanly', async () => {
    const registry = new ProcessTreeRegistry();
    const pidFile = path.join(makeTempDir('nw-proc-'), 'child.pid');

    const parentScript = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      setInterval(() => {}, 1000);
    `;

    const parent = spawn(process.execPath, ['-e', parentScript], {
      stdio: 'ignore',
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    registry.register(parent);

    // Wait for grandchild PID to be written
    const deadline = Date.now() + 8000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(fs.existsSync(pidFile)).toBe(true);

    const parentPid = parent.pid!;
    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(isProcessAlive(parentPid)).toBe(true);
    expect(isProcessAlive(grandchildPid)).toBe(true);

    const term = await terminateProcessTree(parentPid, { reason: 'unit-test-tree-kill' });
    expect(term.terminated).toBe(true);

    // Allow OS a brief moment to reap handles
    await new Promise((r) => setTimeout(r, 400));
    expect(isProcessAlive(parentPid)).toBe(false);
    expect(isProcessAlive(grandchildPid)).toBe(false);
  });
});

describe('Real Umami read-only analysis, differential replay, receipt & 9AM report live Replay action', () => {
  test.skipIf(!fs.existsSync(UMAMI_REF))('independently verifies date.test.ts TZ bug, finds UMAMI-DATE-001, runs end-to-end pipeline and live HTTP Replay', async () => {
    expect(fs.existsSync(UMAMI_REF)).toBe(true);

    const analysis = analyzeUmamiRepository(UMAMI_REF);
    expect(analysis.timezoneAudit.productionCodeCorrect).toBe(true);
    expect(analysis.timezoneAudit.classification).toBe('test_fixture_tz_bug');
    expect(analysis.timezoneAudit.kolkataLosAngelesLocalDate).toContain('2026-07-23');
    expect(analysis.timezoneAudit.utcLosAngelesLocalDate).toContain('2026-07-24');
    expect(analysis.selectedFinding.findingId).toBe('UMAMI-DATE-001');
    expect(analysis.selectedFinding.file).toBe('src/lib/date.ts');
    expect(analysis.selectedFinding.symbol).toBe('getOffsetDateRange');
    expect(
      analysis.publicTestCoverage.some((c) => c.testFile === 'src/lib/date.test.ts'),
    ).toBe(true);

    const stateDir = makeTempDir('nw-e2e-');
    const summary = await runToolChain({ repoRoot: UMAMI_REF, stateDir, runId: 'e2e-replay-test' });

    expect(summary.replay?.differentialVerdict).toBe('fixed');
    expect(summary.replay?.base.independentEvidencePassed).toBe(false); // Reproduced on base!
    expect(summary.replay?.head.independentEvidencePassed).toBe(true); // Fixed on head!
    expect(summary.replay?.head.publicTestsPassed).toBe(true); // Protected date.test.ts passes!
    expect(summary.replay?.protectedTestsAudit.passed).toBe(true);
    expect(summary.replay?.protectedTestsAudit.additiveTestFiles).toContain(
      'src/lib/date-offset-range.additive.test.ts',
    );
    expect(summary.sonar?.status).toBe('not_checked');
    expect(summary.prCandidate?.prState).toBe('draft'); // No Sonar verdict: stays draft.

    // Verify commit-bound receipt & Omega SqliteOmegaProofReceiptStore entry
    const receipt = summary.receipt!;
    expect(receipt.baseCommit).toBe(analysis.baseCommit);
    expect(receipt.headCommit).not.toBe(receipt.baseCommit);
    expect(receipt.verifierVersion).toBe('nightwatch-replay/0.3.0');

    const receiptCheck = verifyCommitBoundReceipt(
      receipt,
      path.join(stateDir, 'mirror.git'),
    );
    expect(receiptCheck.valid).toBe(true);

    const omega = await OmegaCheckpointEngine.open(stateDir);
    try {
      const omegaProof = await omega.getOmegaProofReceipt(receipt.omegaProofReceiptId);
      expect(omegaProof).toBeDefined();
      expect(omegaProof?.passed).toBe(true);
      expect(omegaProof?.receipt).toMatchObject({
        checks: expect.arrayContaining([{
          id: 'sonar-pr-candidate-gate',
          status: 'warning',
          assertions: ['Sonar status: not_checked', 'PR candidate state: draft'],
          summary: summary.sonar?.reason,
        }]),
      });
    } finally {
      omega.close();
    }

    // Verify 9AM HTML report and working live Replay HTTP action
    expect(summary.reportHtmlPath && fs.existsSync(summary.reportHtmlPath)).toBe(true);
    const server = await startReportServer({ stateDir, port: 0 });
    try {
      const htmlResp = await fetch(`${server.baseUrl}/reports/e2e-replay-test`);
      expect(htmlResp.status).toBe(200);
      const html = await htmlResp.text();
      expect(html).toContain('Nightwatch Replay — 9AM Verification Report');
      expect(html).toContain('id="replay-btn"');
      expect(html).toContain(receipt.receiptDigest);

      // Trigger the working Replay action endpoint
      const replayResp = await fetch(`${server.baseUrl}/api/replay/e2e-replay-test`, {
        method: 'POST',
      });
      expect(replayResp.status).toBe(200);
      const replayJson = (await replayResp.json()) as {
        replay: { differentialVerdict: string; replayId: string };
        receiptVerification: { valid: boolean };
      };
      expect(replayJson.receiptVerification.valid).toBe(true);
      expect(replayJson.replay.differentialVerdict).toBe('fixed');
    } finally {
      await server.close();
    }

    // Verify ../umami-reference was strictly read-only (zero modifications)
    const umamiStatus = execFileSync(resolveExecutable('git'), ['-C', UMAMI_REF, 'status', '--porcelain'], {
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
    expect(umamiStatus).toBe('');
  });
});
