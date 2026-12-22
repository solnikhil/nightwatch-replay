# Brief 1: Receipt drift engine

You are building a feature in Nightwatch Replay (TypeScript, Node 24, ESM, vitest). Read README.md,
src/types.ts, src/verifier.ts, src/worktree-manager.ts, src/e2e-replay.ts, src/evidence-freezer.ts,
src/ledger-store.ts and src/receipt.ts before you write anything. Reuse their helpers.

## Problem
Nightwatch opens draft PRs, each with a receipt proving that frozen evidence fails on the base commit
and passes on the fix. The target project keeps moving. Once it does, a receipt describes code that no
longer exists. Nothing re-checks it today.

## Real situation to design for
- Receipts are bound to Umami base 71b7be54. Upstream's `dev` branch is 311 commits (106 first-parent
  steps) ahead. Of 31 draft PRs, 15 touch a file changed upstream since, and PR #29 no longer merges.

## Build `src/drift-lane.ts`
1. List first-parent upstream commits after a cursor, oldest first. The caller supplies the git dir and ref.
2. For one receipt-bearing PR and one new upstream commit, return exactly one outcome:
   - `carried_forward`: none of the PR's changed files differ from the last commit checked. Nothing was
     run, and the record must say so. This is not a verification.
   - `conflict`: the PR no longer merges (use `git merge-tree --write-tree`). Record the conflicting files.
   - `obsolete`: the frozen evidence now passes on the new upstream commit without the PR.
   - `still_valid`: evidence fails on the new upstream commit and passes on the merged tree.
   - `broken`: evidence fails on the merged tree, or public tests that pass upstream fail on it.
   - `inconclusive`: could not be judged (import or environment error, timeout, missing dependency,
     evidence line no longer locatable). Record the reason. Never turn this into another outcome.
3. Preserve the bundle's evidence kind. A `static_recheck` receipt can never yield a record that claims
   behavioral replay.
4. Persist outcomes and the per-PR cursor in the SQLite ledger, unique on (PR, PR head, upstream commit),
   so a killed process resumes without repeating finished checks. Keep schema changes additive: existing
   ledgers must still open.
5. Clean up every worktree you create, including after errors.

## Tests: `tests/drift-lane.test.ts`
Use small real git repositories in temp directories, not mocked git. Cover all six outcomes, resume after
an interrupted run, no duplicate rows, static label preservation, and opening an older ledger.

## Rules
- Do not edit or delete existing tests. Do not weaken any existing check.
- No finding-specific or PR-number-specific code. No invented results or sample data in src/.
- Do not touch src/shift-runner.ts, src/cli.ts or the report files; that is brief 2.
- Pass argument arrays to git, never shell strings. Do not push, and do not use the network.
- `npm run typecheck` and `npm test` must pass. Commit in small, clear steps on the current branch.
- Finish with: what you built, test results, and anything you are unsure about.
