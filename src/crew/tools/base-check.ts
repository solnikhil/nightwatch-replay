/** The free, commit-bound gate in front of any paid Fixer work. */
import { verifyFrozenEvidenceIntegrity } from '../../evidence-freezer.js';
import { reproducesFrozenFinding, runIndependentEvidenceCheck } from '../../verifier.js';
import { checkoutDetachedReplayWorktree, ensureLocalMirror, removeWorktree } from '../../worktree-manager.js';
import type { FixCheckInput } from '../roles/fixer.js';
import { abortable, type Prepared, type ToolState } from './shared.js';

type EvidenceCheck = typeof runIndependentEvidenceCheck;

export async function checkBase(input: FixCheckInput, prepared: Prepared, repoRoot: string, state: ToolState,
  check: EvidenceCheck = runIndependentEvidenceCheck): Promise<string | undefined> {
  const { evidence } = prepared;
  const base = input.repoBase;
  if (evidence.baseCommit !== base) return 'frozen evidence is for a different base commit';
  if ((check === runIndependentEvidenceCheck || evidence.evidenceKind === 'rerun_statistics') && !verifyFrozenEvidenceIntegrity(evidence).valid) {
    return 'frozen evidence did not pass its integrity check';
  }
  const previous = state.read<{ base: string; sha: string; reason: string | null }>('base-check', input.jobId);
  if (previous?.base === base && previous.sha === evidence.evidenceSha256) return previous.reason ?? undefined;

  let reason: string | null = null;
  if (evidence.evidenceKind === 'rerun_statistics') {
    // Scout already ran the base suite in an isolated environment. Require its frozen, commit-bound
    // observations rather than hoping the same intermittent failure happens again in a second sample.
    const stats = evidence.rerunStatistics;
    if (!stats || !Number.isInteger(stats.baseRuns) || !Number.isInteger(stats.baseFailures) || stats.baseFailures < 1 || stats.baseFailures > stats.baseRuns) {
      reason = 'no valid failing base trial was recorded';
    }
  } else {
    const { stateDir } = state;
    const mirrorDir = ensureLocalMirror(repoRoot, stateDir);
    const dir = checkoutDetachedReplayWorktree({ mirrorDir, repoRoot, stateDir, commit: base, tag: 'pre-repair-base' });
    try {
      const result = await abortable(input.signal, (processRegistry) => check({ worktreeDir: dir, evidence, processRegistry, compilerPhase: 'base' }));
      if (!reproducesFrozenFinding(evidence.findingId, result.exitCode, result.output)) {
        const observation = result.compilerObservation;
        reason = observation ? `${observation.check.status === 'not_run' ? 'not_run: ' : ''}${observation.check.reason} (${observation.types})`
          : result.passed ? 'the frozen check passes on base' : `the frozen check did not demonstrate the finding on base (exit ${result.exitCode})`;
        if (observation?.check.status === 'not_run') return reason;
      }
    } finally {
      removeWorktree(mirrorDir, dir);
    }
  }
  input.signal.throwIfAborted();
  state.write('base-check', input.jobId, { base, sha: evidence.evidenceSha256, reason });
  return reason ?? undefined;
}
