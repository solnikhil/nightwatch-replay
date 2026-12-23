/**
 * Real Verifier tools. Everything is read from a clean checkout of the commit and from evidence frozen before the
 * repair: scope rules, protected tests, then base-versus-head replay with the public tests (TZ=UTC, NODE_ENV=test).
 */
import fs from 'node:fs';
import path from 'node:path';
import { sha256String, snapshotProtectedTests, verifyProtectedTestsIntegrity } from '../../isolation.js';
import { OmegaCheckpointEngine } from '../../omega-checkpoints.js';
import { issueCommitBoundReceipt } from '../../receipt.js';
import { compilerDetails, compilerVerdict } from '../../sonar-compiler.js';
import type { DifferentialReplayResult, PrCandidateRecord, ProtectedTestAudit } from '../../types.js';
import { runDifferentialReplay } from '../../verifier.js';
import {
  checkoutDetachedReplayWorktree,
  ensureLocalMirror,
  removeWorktree,
  unlinkNodeModulesJunction,
  validateRepairScope,
} from '../../worktree-manager.js';
import { additiveOutcome, notRun, publicOutcome } from '../honest.js';
import type { TestRun } from '../messages.js';
import { jobIdFor } from '../roles/scout.js';
import type { VerifierTools } from '../roles/verifier.js';
import type { Intent } from './fixer-tools.js';
import {
  abortable,
  attemptRunId,
  git,
  publishBranch,
  type CrewToolsConfig,
  type Prepared,
  type ToolState,
} from './shared.js';

export interface VerifierDeps {
  readonly replay?: typeof runDifferentialReplay;
}

/** What the Publisher needs later about a passed verification. */
export interface Verification {
  readonly commit: string;
  readonly replay: DifferentialReplayResult;
  readonly publishBlocked?: string;
  /** The finding's fingerprint; the recovery proof uses it to spot two candidates for one finding. */
  readonly findingId?: string;
}

interface Checked {
  readonly prepared: Prepared;
  readonly replay: DifferentialReplayResult;
  readonly audit: ProtectedTestAudit;
  readonly files: string[];
  readonly publishBlocked?: string;
}

export function verifierTools(config: CrewToolsConfig, state: ToolState, deps: VerifierDeps = {}): VerifierTools {
  const repoRoot = path.resolve(config.repoRoot);
  const { stateDir } = state;
  const checked = new Map<string, Checked>();
  const byCommit = new Map<string, Checked>();

  const cleanCheckout = (commit: string, tag: string) => {
    const mirrorDir = ensureLocalMirror(repoRoot, stateDir);
    const dir = checkoutDetachedReplayWorktree({ mirrorDir, repoRoot, stateDir, commit, tag });
    return { dir, dispose: () => removeWorktree(mirrorDir, dir) };
  };

  /** The same scope rules the repair was held to, applied again to the commit itself. */
  function checkScope(commit: string, base: string, prepared: Prepared): void {
    if (git(['--git-dir', state.mirrorDir, 'rev-list', '--parents', '-n', '1', commit]) !== `${commit} ${base}`) {
      throw new Error('commit is not a single commit on top of the base');
    }
    const scratch = cleanCheckout(commit, 'scope');
    try {
      unlinkNodeModulesJunction(scratch.dir);
      git(['-C', scratch.dir, 'reset', '--soft', base]);
      const finding = prepared.analysis.selectedFinding;
      const flaky = finding.workLane === 'lane_b_flaky_test' ? finding.flakyDiagnosis?.targetSourceFiles : undefined;
      const additive = prepared.evidence.additiveTestProvenance;
      validateRepairScope({
        worktreeDir: scratch.dir,
        baseCommit: base,
        targetFile: finding.file,
        allowedTargetFiles: flaky?.length ? flaky : [finding.file],
        allowedAdditiveTestPath: additive?.commitToPr ? additive.proposedPrTestPath : undefined,
      });
    } finally {
      scratch.dispose();
    }
  }

  function protectedAudit(dir: string, base: string): ProtectedTestAudit {
    const clean = cleanCheckout(base, 'base');
    try {
      return verifyProtectedTestsIntegrity(dir, snapshotProtectedTests(clean.dir));
    } finally {
      clean.dispose();
    }
  }

  /** Fixture repairs and tests written by a developer agent are never offered for review as the crew's work. */
  function blockedReason(jobId: string, prepared: Prepared): string | undefined {
    const fixture = [1, 2].some((attempt) => {
      const run = attemptRunId(jobId, attempt);
      return (
        state.read<Intent>('intent', run)?.driver === 'deterministic_test_patch' ||
        state.ledger.getRepairAttempts(run).some((a) => a.usage?.provider === 'deterministic_test_patch')
      );
    });
    if (fixture || config.repairDriver === 'deterministic_test_patch') return 'fixture repair (test double)';
    if (prepared.evidence.additiveTestProvenance?.authoringMethod === 'developer_agent_authored') {
      return 'developer_agent_authored additive test';
    }
    return undefined;
  }

  const seen = (dir: string): Checked => {
    const result = checked.get(dir);
    if (!result) throw new Error('evidence was not checked for this checkout');
    return result;
  };

  return {
    async checkout(_jobId, commit) {
      return cleanCheckout(commit, 'verify');
    },

    async checkEvidence(dir, job, commit, signal) {
      checked.delete(dir);
      const jobId = jobIdFor(job.finding);
      const prepared = state.read<Prepared>('prepared', jobId);
      if (!prepared) return { run: notRun('no frozen evidence for this job'), detail: {} };
      const base = job.repoBase;
      const full = git(['-C', dir, 'rev-parse', 'HEAD']);
      if (full !== commit) return { run: notRun('the checkout is not at the commit under review'), detail: {} };
      try {
        checkScope(commit, base, prepared);
      } catch (error) {
        return { run: { outcome: 'fail', reason: `scope: ${error instanceof Error ? error.message : String(error)}` }, detail: {} };
      }

      const audit = protectedAudit(dir, base);
      const finding = prepared.analysis.selectedFinding;
      const files = [
        ...new Set([
          ...(finding.targetTestFile ? [finding.targetTestFile] : []),
          ...prepared.analysis.publicTestCoverage.map((c) => c.testFile),
        ]),
      ].filter((file) => fs.existsSync(path.join(dir, file)));
      const replay = await abortable(signal, (processRegistry) =>
        (deps.replay ?? runDifferentialReplay)({
          runId: jobId,
          mirrorDir: state.mirrorDir,
          repoRoot,
          stateDir,
          baseCommit: base,
          headCommit: commit,
          evidence: prepared.evidence,
          protectedTestsAudit: audit,
          publicTestFiles: files,
          processRegistry,
        }),
      );
      signal.throwIfAborted();
      state.ledger.recordReplay(replay);
      const publishBlocked = blockedReason(jobId, prepared);
      const result: Checked = { prepared, replay, audit, files, ...(publishBlocked ? { publishBlocked } : {}) };
      checked.set(dir, result);
      byCommit.set(commit, result);

      const verdict = replay.differentialVerdict;
      // Killed or unstartable checks say nothing about the commit.
      const unrunnable = [replay.base, replay.head].some((c) => [-1, 127].includes(c.independentEvidenceExitCode));
      const run: TestRun = compilerVerdict(replay) ?? (
        verdict === 'fixed'
          ? { outcome: 'pass' }
          : unrunnable
            ? notRun(`the evidence check could not run (${verdict})`)
            : { outcome: 'fail', reason: verdict });
      const additive = prepared.evidence.additiveTestProvenance;
      return {
        run,
        detail: {
          verdict,
          baseCommit: base,
          replayEvidenceKind: replay.evidenceKind,
          ...compilerDetails(replay),
          replayProvenance: additive
            ? `${job.finding.provenance}; additive test ${additive.authoringMethod}`
            : job.finding.provenance,
          ...(publishBlocked ? { publishBlocked } : {}),
        },
      };
    },

    async publicTests(dir) {
      // The evidence check ended early (not run, or out of scope): no tests ran either.
      if (!checked.has(dir)) return { ...notRun('the evidence check ended before the tests'), files: [] };
      const { replay, files } = seen(dir);
      const outcome = files.length === 0 ? 'not_run' : publicOutcome(replay.head);
      if (outcome === 'pass') return { outcome, files };
      const reason =
        outcome === 'fail'
          ? `public tests failed: ${files.join(', ')}`
          : (replay.head.publicTestsNotRunReason ?? 'no public test file for this finding');
      return { outcome, reason, files };
    },

    async additiveTests(dir) {
      if (!checked.has(dir)) return notRun('the evidence check ended before the tests');
      const { replay } = seen(dir);
      const outcome = additiveOutcome(replay.head);
      if (outcome === 'pass') return { outcome };
      return outcome === 'fail' ? { outcome, reason: 'additive tests failed' } : notRun('no additive tests to run');
    },

    async writeReceipt({ jobId, commit }) {
      const result = byCommit.get(commit);
      if (!result || result.replay.differentialVerdict !== 'fixed') {
        throw new Error('no passing replay to write a receipt for');
      }
      const { prepared, replay, audit, publishBlocked } = result;
      const base = replay.baseCommit;
      const finding = prepared.analysis.selectedFinding;
      const attempts = [1, 2].flatMap((a) => state.ledger.getRepairAttempts(attemptRunId(jobId, a)));
      const spend = [1, 2].map((a) => state.ledger.getSpendSummary(attemptRunId(jobId, a)));
      const settled = spend.reduce((sum, s) => sum + s.totalSettledUsd, 0);
      const reserved = spend.reduce((sum, s) => sum + s.totalReservedUsd, 0);
      const omega = await OmegaCheckpointEngine.open(stateDir);
      try {
        const { record } = await omega.ensureRun(`${jobId}-verify`, repoRoot, {
          stateDir,
          maxBudgetUsd: reserved,
          maxAttempts: 2,
          repairDriver: config.repairDriver,
        });
        const git2 = (args: string[]) => git(['--git-dir', state.mirrorDir, ...args]);
        const receipt = await issueCommitBoundReceipt({
          runId: jobId,
          omegaRunId: record.id,
          omegaEngine: omega,
          analysis: prepared.analysis,
          evidence: prepared.evidence,
          repair: {
            succeeded: true,
            baseCommit: base,
            headCommit: commit,
            branchName: publishBranch(jobId),
            worktreeDir: state.mirrorDir,
            patchSha256: sha256String(git2(['diff', base, commit])),
            diffStat: git2(['diff', '--stat', base, commit]),
            attempts,
            totalCostUsd: settled,
            protectedTestsAudit: audit,
          },
          replay,
          sonar: {
            status: 'unavailable',
            graphAvailable: false,
            commitBound: false,
            expectedHeadCommit: commit,
            analyzedCommitSha: null,
            hostUrl: config.sonarHostUrl ?? null,
            projectKey: config.sonarProjectKey ?? null,
            pullRequestKey: null,
            qualityGateStatus: null,
            reason: 'No PR exists yet at verification time.',
            recommendedPrState: 'draft',
            checkedAt: new Date().toISOString(),
          },
          prCandidate: {
            prState: 'draft',
            idempotencyKey: sha256String(`${repoRoot}|${finding.fingerprint}|${base}`),
          } as PrCandidateRecord,
          spendSummary: {
            maxBudgetUsd: reserved,
            totalReservedUsd: reserved,
            totalSettledUsd: settled,
            attemptsUsed: spend.reduce((sum, s) => sum + s.attemptsUsed, 0),
            maxAttempts: 2,
          },
        });
        await omega.completeVerification(record.id, receipt.receiptId);
        state.ledger.saveReceipt(receipt);
        state.write('verified', jobId, {
          commit,
          replay,
          findingId: finding.fingerprint,
          ...(publishBlocked ? { publishBlocked } : {}),
        } satisfies Verification);
        return receipt.receiptId;
      } finally {
        omega.close();
      }
    },
  };
}
