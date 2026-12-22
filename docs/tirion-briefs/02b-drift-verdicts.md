# Brief 2b: drift verdicts must not come from text searches

## How to run commands in this session (important)
Any shell command that runs longer than 30 seconds kills this session. Never run vitest directly, and
never use `then_run` with a test. Run tests only through this helper, named files only:
- `node ../tirion-tools/job.mjs test tests/drift-lane.test.ts` starts the tests and waits up to 20 seconds.
- If it prints STILL RUNNING, call `node ../tirion-tools/job.mjs wait`, and repeat until FINISHED.
Pass `yield_time_ms: 30000` on those calls and on `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`.
`npx` is blocked. Do not run the full suite; the reviewer does.

## Problem, found by running `drift` on the 31 real PRs (106 upstream steps)
The command recorded 12 `obsolete` and 4 `broken` outcomes. All 16 are false:
- Receipts for `static_recheck` findings hold evidence that searches source text. Some search a window of
  fixed base line numbers; when code above moves, the window misses the flagged line and the check
  "passes". `src/lib/colors.ts` was called obsolete while all three bare `parseInt` calls were still there.
- Others count a literal and compare with the count at the base commit. `src/lib/params.ts` gained new
  uses of `/\d+$/` elsewhere, so the merged tree "fails" although the PR's own fix is intact.
A text search tied to one commit says nothing reliable about another commit.

## Build
1. For `static_recheck` subjects, never execute the frozen text evidence on another commit. Judge by the
   PR's own hunks instead (diff base..head, comparing trimmed lines and ignoring line numbers):
   - the lines the PR removes still occur upstream, and the clean merge has fewer occurrences of them and
     contains the PR's added lines: `still_valid`, reason "the flagged code is still upstream and the
     merge still replaces it (text comparison, nothing was executed)", `executed: false`;
   - the removed lines are gone or changed upstream: `inconclusive`, settled, reason "the flagged code
     changed upstream; a person should check whether this PR is still needed".
   - `obsolete` and `broken` are never produced by text comparison. `conflict` stays as it is.
2. For findings with rule `typescript:S8786`, whatever label the old receipt has, first try the existing
   real-function benchmark (`resolveS8786TargetInvocation` and `benchmarkS8786Differential` in
   src/input-minimizer.ts) with the upstream commit as "base" and the merged commit as "head". Study its
   inputs and verdicts first and reuse it unchanged if you can.
   - Slow upstream and linear merged: `still_valid`. Linear upstream, confirmed by a repeat: `obsolete`.
     Slow on both, confirmed by a repeat: `broken`. Anything noisy: `inconclusive`, transient.
   - Not runnable standalone: fall back to rule 1.
   Record in the outcome's detail which method was used: `function_benchmark`, `frozen_evidence`,
   `text_comparison` or `public_tests`. The report shows the method for each PR. Such a check may say it
   ran the real function. It must not claim the original receipt was a behavioral replay.
3. Frozen evidence that calls real code (`behavioral_replay`) keeps today's path.
4. Public tests: do item 1 of docs/tirion-briefs/03-watch-shift.md now (only that item). A `broken` outcome
   from public tests, confirmed as today, is allowed for every kind of receipt.
5. The report must not count text comparisons as checks that ran. Show three counts: executed, text
   comparison only, carried forward.

## Tests
Add regressions, with neutral example code, for: flagged line moved down by new code above it; same
literal added elsewhere in the file; flagged line rewritten upstream; an S8786 function that upstream
really made linear; one still slow; one that cannot run standalone; a clean merge that breaks a public
test. Tests that encoded the old static behaviour may be updated; say which and why.

## Rules
- No PR- or finding-specific code. Do not edit src/shift-runner.ts. Do not change existing evidence files.
- Typecheck passes. Commit in small, clear steps, including the untracked brief 3 file as it is. Do not push.
- Finish with what you built, test results and open doubts.
