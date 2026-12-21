import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  NightwatchLedgerStore,
  OmegaCheckpointEngine,
  isProcessAlive,
  runNightwatchPipeline,
  terminateProcessTree,
} from '../src/index.js';

const UMAMI_REF = path.resolve(process.cwd(), '..', 'umami-reference');
const TSX_CLI = path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
const CLI_ENTRY = path.resolve(process.cwd(), 'src', 'cli.ts');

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
      // ignore locked handles on Windows
    }
  }
});

describe('Real OS kill / Omega SqliteDurableRunStore resume / one local PR candidate', () => {
  test.skipIf(!fs.existsSync(UMAMI_REF))('kills a live Nightwatch controller mid-flight, recovers via Omega checkpoints, resumes cleanly, and produces one local PR candidate', async () => {
    const stateDir = makeTempDir('nw-kill-resume-');
    const runId = 'real-kill-resume-run';

    // 1. Spawn a REAL OS child process running the pipeline with a delay right before pr_staged
    const child = spawn(
      process.execPath,
      [
        TSX_CLI,
        CLI_ENTRY,
        'run',
        '--repo',
        UMAMI_REF,
        '--state-dir',
        stateDir,
        '--run-id',
        runId,
        '--driver',
        'deterministic_test_patch',
        '--delay-stage',
        'pr_staged',
        '--delay-ms',
        '25000',
      ],
      {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    const childPid = child.pid!;
    let stderrLog = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrLog += chunk.toString('utf8');
    });

    // 2. Poll Omega SqliteDurableRunStore until `verified` checkpoint is committed on disk (right before `pr_staged`)
    const waitDeadline = Date.now() + 240_000;
    let reachedVerifiedCheckpoint = false;
    while (Date.now() < waitDeadline) {
      if (fs.existsSync(path.join(stateDir, 'omega-durable-runs.sqlite'))) {
        const omega = await OmegaCheckpointEngine.open(stateDir);
        try {
          const rec = await omega.findByNightwatchRunId(runId);
          if (rec) {
            const st = omega.extractState(rec);
            if (st.completedStages.includes('verified')) {
              reachedVerifiedCheckpoint = true;
              break;
            }
          }
        } finally {
          omega.close();
        }
      }
      if (!isProcessAlive(childPid)) {
        break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }

    expect(reachedVerifiedCheckpoint, `Child exited early; stderr: ${stderrLog}`).toBe(true);
    expect(isProcessAlive(childPid)).toBe(true);

    // 3. REAL OS KILL of the live controller process tree mid-flight!
    const killResult = await terminateProcessTree(childPid, {
      reason: 'real-kill-resume-test',
    });
    expect(killResult.terminated).toBe(true);
    await new Promise((r) => setTimeout(r, 400));
    expect(isProcessAlive(childPid)).toBe(false);

    // Confirm state right after OS kill: Omega run is still `running` (orphaned), 0 PRs staged yet
    const ledgerAfterKill = new NightwatchLedgerStore(
      path.join(stateDir, 'nightwatch-ledger.sqlite'),
    );
    const omegaAfterKill = await OmegaCheckpointEngine.open(stateDir);
    let headCommitBeforeKill: string | null = null;
    try {
      const rec = await omegaAfterKill.findByNightwatchRunId(runId);
      expect(rec).toBeDefined();
      expect(rec!.status).toBe('running');
      const st = omegaAfterKill.extractState(rec!);
      expect(st.lastCompletedStage).toBe('verified');
      headCommitBeforeKill = (st.stagePayloads.repaired as { headCommit?: string })?.headCommit ?? null;
      expect(headCommitBeforeKill).toBeTruthy();
      expect(ledgerAfterKill.listPrCandidates()).toHaveLength(0);
    } finally {
      ledgerAfterKill.close();
      omegaAfterKill.close();
    }

    // 4. Resume the killed run from authoritative Omega checkpoints
    const resumed = await runNightwatchPipeline({
      repoRoot: UMAMI_REF,
      stateDir,
      runId,
      repairDriver: 'deterministic_test_patch',
    });

    expect(resumed.status).toBe('succeeded');
    expect(resumed.resumedFromStage).toBe('verified');
    // Must reuse the exact headCommit produced before the kill (did NOT re-run repair!)
    expect(resumed.repair?.headCommit).toBe(headCommitBeforeKill);
    expect(resumed.prCandidate?.createdNew).toBe(true);
    expect(resumed.prCandidate?.prState).toBe('draft');
    expect(resumed.receipt?.headCommit).toBe(headCommitBeforeKill);

    // 5. Verify Omega recorded crash recovery (`recovered_stale:...`) and completed
    const omegaFinal = await OmegaCheckpointEngine.open(stateDir);
    try {
      const rec = await omegaFinal.findByNightwatchRunId(runId);
      expect(rec?.status).toBe('succeeded');
      expect(rec?.checkpoints.some((c) => c.reason.startsWith('recovered_stale:'))).toBe(true);
    } finally {
      omegaFinal.close();
    }

    // 6. Re-running the same runId AND running a second runId for the same finding+baseCommit
    //    must NEVER create duplicate PRs!
    const rerunSame = await runNightwatchPipeline({
      repoRoot: UMAMI_REF,
      stateDir,
      runId,
      repairDriver: 'deterministic_test_patch',
    });
    expect(rerunSame.status).toBe('succeeded');

    const secondRun = await runNightwatchPipeline({
      repoRoot: UMAMI_REF,
      stateDir,
      runId: 'second-run-same-finding',
      repairDriver: 'deterministic_test_patch',
    });
    expect(secondRun.status).toBe('succeeded');
    expect(secondRun.prCandidate?.createdNew).toBe(false);

    const ledgerFinal = new NightwatchLedgerStore(
      path.join(stateDir, 'nightwatch-ledger.sqlite'),
    );
    try {
      // Exactly ONE PR candidate row in SQLite WAL ledger despite kill + resume + duplicate run!
      expect(ledgerFinal.listPrCandidates()).toHaveLength(1);
      // Original run spent only 1 repair attempt (not repeated on resume)
      expect(ledgerFinal.getSpendSummary(runId).attemptsUsed).toBe(1);
    } finally {
      ledgerFinal.close();
    }
  });
});
