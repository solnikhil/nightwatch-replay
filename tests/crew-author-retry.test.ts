import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { FixInput } from '../src/crew/roles/fixer.js';
import { fixerTools, type FixerDeps } from '../src/crew/tools/fixer-tools.js';
import { ToolState, type Prepared } from '../src/crew/tools/shared.js';
import { authorAdditiveTestWithTirion } from '../src/lane-a-additive-test.js';
import type { AnalysisResult, StaticFinding } from '../src/types.js';

vi.mock('../src/lane-a-additive-test.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lane-a-additive-test.js')>()),
  authorAdditiveTestWithTirion: vi.fn(),
}));
vi.mock('../src/worktree-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/worktree-manager.js')>()),
  prepareCleanLocalWorktree: () => ({ worktreeDir: 'local-fixture', branchName: 'nightwatch/test' }),
}));

it('retries rate-limited Lane A authoring under a fresh ledger ID and keeps evidence under the job ID', async () => {
  const state = new ToolState(fs.mkdtempSync(path.join(os.tmpdir(), 'nw-author-retry-')));
  try {
    const repoRoot = state.stateDir;
    const jobId = 'author-job';
    const repoBase = 'b'.repeat(40);
    const selectedFinding: StaticFinding = {
      findingId: 'fixture', ruleId: 'fixture-rule', severity: 'low', file: 'a.ts', symbol: 'a',
      line: 1, column: 1, title: 'Fixture', summary: '', evidenceSnippet: '', rootCause: '',
      expectedContract: '', fingerprint: 'fixture', workLane: 'lane_a_additive_test',
    };
    const analysis: AnalysisResult = {
      repoRoot, baseCommit: repoBase, analyzedAt: new Date().toISOString(), selectedFinding,
      findings: [selectedFinding], publicTestCoverage: [],
    };
    const input: FixInput = {
      jobId, repoBase, attempt: 1, capUsd: 1, signal: new AbortController().signal,
      finding: { ...selectedFinding, lane: 'additive_test', evidenceKind: 'static_recheck', provenance: 'fixture', data: { analysis } },
    };

    const firstRun = `${jobId}_lane_a_author`;
    const retryRun = `${firstRun}_1`;
    const author = vi.mocked(authorAdditiveTestWithTirion).mockImplementation(async (params) => {
      const runId = params.authorRunId ?? `${params.runId}_lane_a_author`;
      const reserveUsd = params.perSessionCapUsd;
      const reservation = params.ledger.reservePrelaunchSpend({
        runId, attemptIndex: 1, reserveUsd, maxBudgetUsd: reserveUsd, maxAttempts: 1,
      });
      const limited = runId === firstRun;
      params.ledger.settleSpendReservation(reservation.reservationId, limited ? 0.125 : 0.25, 'failed');
      if (limited) throw new Error('HTTP 429 rate limit');
      return null;
    });
    const repair = vi.fn<NonNullable<FixerDeps['repair']>>(async ({ baseCommit, branchName, worktreeDir }) => ({
      succeeded: true, baseCommit, headCommit: 'c'.repeat(40), branchName, worktreeDir,
      patchSha256: null, diffStat: '', attempts: [], totalCostUsd: 0,
      protectedTestsAudit: {
        passed: true, preExistingCount: 0, modifiedFiles: [], deletedFiles: [], additiveTestFiles: [], snapshotDigest: '',
      },
    }));
    const tools = fixerTools({
      repoRoot, stateDir: state.stateDir, publishMode: 'local', repairDriver: 'tirion',
      tirionProviderProfile: 'unused', tirionModel: 'unused', maxModelRequests: 1, attemptTimeoutSec: 1,
      lanes: ['lane_a_additive_test'],
    }, state, { repair });

    await expect(tools.repair(input)).rejects.toMatchObject({ name: 'ServiceLimitError', spendUsd: 0.125 });
    expect(repair).not.toHaveBeenCalled();
    expect(state.read('author-limited', jobId)).toBe(1);

    await expect(tools.repair(input)).resolves.toMatchObject({ commit: 'c'.repeat(40), spendUsd: 0.25 });
    expect(author).toHaveBeenNthCalledWith(2, expect.objectContaining({ runId: jobId, authorRunId: retryRun }));
    expect(state.ledger.getSpendSummary(firstRun).attemptsUsed).toBe(1);
    expect(state.ledger.getSpendSummary(retryRun)).toMatchObject({ attemptsUsed: 1, totalSettledUsd: 0.25 });
    expect(repair).toHaveBeenCalledWith(expect.objectContaining({ maxBudgetUsd: 0.75 }));
    expect(state.read<Prepared>('prepared', jobId)?.evidence.runId).toBe(jobId);
  } finally {
    state.close();
    fs.rmSync(state.stateDir, { recursive: true, force: true });
  }
});
