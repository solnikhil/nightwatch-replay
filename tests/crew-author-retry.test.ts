import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { FixInput } from '../src/crew/roles/fixer.js';
import { fixerTools, type FixerDeps } from '../src/crew/tools/fixer-tools.js';
import { ToolState, type Prepared } from '../src/crew/tools/shared.js';
import { authorAdditiveTestWithTirion } from '../src/lane-a-additive-test.js';
import type { AnalysisResult, StaticFinding } from '../src/types.js';
import { ProcessTreeRegistry } from '../src/win-process-tree.js';

vi.mock('../src/lane-a-additive-test.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lane-a-additive-test.js')>();
  // Replace only the executable. The real author reads the result file and settles the SQLite reservation.
  const stub = `
    const file = process.argv[process.argv.indexOf('--result-file') + 1];
    const retry = file.endsWith('_1.json');
    require('node:fs').writeFileSync(file, JSON.stringify({
      error: retry ? 'No test generated' : 'HTTP 429 rate limit',
      usage: { session: { estimated_usd_micros: retry ? 250000 : 125000 } },
    }));
    process.exitCode = 1;
  `;
  return {
    ...actual,
    authorAdditiveTestWithTirion: vi.fn((params: Parameters<typeof actual.authorAdditiveTestWithTirion>[0]) =>
      actual.authorAdditiveTestWithTirion({
        ...params,
        commandOverride: { file: process.execPath, prefixArgs: ['-e', stub, '--'] },
      }),
    ),
  };
});
vi.mock('../src/worktree-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/worktree-manager.js')>()),
  ensureLocalMirror: () => 'local-mirror',
  checkoutDetachedReplayWorktree: ({ stateDir }: { stateDir: string }) => stateDir,
  removeWorktree: () => {},
  prepareCleanLocalWorktree: () => ({ worktreeDir: 'local-fixture', branchName: 'nightwatch/test' }),
}));

const selectedFinding: StaticFinding = {
  findingId: 'fixture', ruleId: 'fixture-rule', severity: 'low', file: 'a.ts', symbol: 'a',
  line: 1, column: 1, title: 'Fixture', summary: '', evidenceSnippet: '', rootCause: '',
  expectedContract: '', fingerprint: 'fixture', workLane: 'lane_a_additive_test',
};

it('retries rate-limited Lane A authoring under a fresh ledger ID and keeps evidence under the job ID', async () => {
  const state = new ToolState(fs.mkdtempSync(path.join(os.tmpdir(), 'nw-author-retry-')));
  try {
    const repoRoot = state.stateDir;
    const jobId = 'author-job';
    const repoBase = 'b'.repeat(40);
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
    const author = vi.mocked(authorAdditiveTestWithTirion);
    author.mockClear();
    const repair = vi.fn<NonNullable<FixerDeps['repair']>>(async ({ baseCommit, branchName, worktreeDir }) => ({
      succeeded: true, baseCommit, headCommit: 'c'.repeat(40), branchName, worktreeDir,
      patchSha256: null, diffStat: '', attempts: [], totalCostUsd: 0,
      protectedTestsAudit: {
        passed: true, preExistingCount: 0, modifiedFiles: [], deletedFiles: [], additiveTestFiles: [], snapshotDigest: '',
      },
    }));
    const config = {
      repoRoot, stateDir: state.stateDir, publishMode: 'local' as const, repairDriver: 'tirion' as const,
      tirionProviderProfile: 'unused', tirionModel: 'unused', maxModelRequests: 1, attemptTimeoutSec: 1,
      lanes: ['lane_a_additive_test' as const],
    };
    const gateClosed = fixerTools(config, state, { repair,
      baseEvidenceCheck: async () => ({ exitCode: 0, passed: true, durationMs: 0, output: '{}' }) });
    await expect(gateClosed.repair({ ...input, jobId: 'absent-base-defect' })).resolves.toMatchObject({
      notReproduced: 'the frozen check passes on base', spendUsd: 0,
    });
    expect(author).not.toHaveBeenCalled();
    expect(repair).not.toHaveBeenCalled();

    const tools = fixerTools(config, state, { repair, baseEvidenceCheck: async ({ evidence }) => ({
      exitCode: 1, passed: false, durationMs: 0, output: JSON.stringify({ findingId: evidence.findingId, total: 1,
        results: [{ kind: 'defect', passed: false, error: 'fixture reproduces' }] }),
    }) });

    await expect(tools.repair(input)).rejects.toMatchObject({ name: 'ServiceLimitError', spendUsd: 0.125 });
    expect(repair).not.toHaveBeenCalled();
    expect(state.read('author-limited', jobId)).toBe(1);
    expect(state.ledger.getSpendSummary(firstRun).reservations).toMatchObject([{ status: 'failed', settledUsd: 0.125 }]);

    await expect(tools.repair(input)).resolves.toMatchObject({ commit: 'c'.repeat(40), spendUsd: 0.25 });
    expect(author).toHaveBeenNthCalledWith(2, expect.objectContaining({ runId: jobId, authorRunId: retryRun }));
    expect(state.ledger.getSpendSummary(firstRun).attemptsUsed).toBe(1);
    expect(state.ledger.getSpendSummary(retryRun)).toMatchObject({ attemptsUsed: 1, totalSettledUsd: 0.25 });
    expect(repair).toHaveBeenCalledWith(expect.objectContaining({ maxBudgetUsd: 0.75 }));
    expect(state.read<Prepared>('prepared', jobId)?.evidence).toMatchObject({ runId: jobId, evidenceKind: 'static_recheck' });
  } finally {
    state.close();
    fs.rmSync(state.stateDir, { recursive: true, force: true });
  }
});

it('still returns no draft for a provider limit when the caller has no Crew authoring ID', async () => {
  const state = new ToolState(fs.mkdtempSync(path.join(os.tmpdir(), 'nw-author-legacy-')));
  try {
    await expect(authorAdditiveTestWithTirion({
      runId: 'legacy', repoRoot: state.stateDir, baseCommit: 'b'.repeat(40), stateDir: state.stateDir,
      finding: selectedFinding, ledger: state.ledger, processRegistry: new ProcessTreeRegistry(),
      perSessionCapUsd: 0.5, tirionProviderProfile: 'unused', tirionModel: 'unused',
    })).resolves.toBeNull();
    expect(state.ledger.getSpendSummary('legacy_lane_a_author').reservations)
      .toMatchObject([{ status: 'failed', settledUsd: 0.125 }]);
  } finally {
    state.close();
    fs.rmSync(state.stateDir, { recursive: true, force: true });
  }
});
