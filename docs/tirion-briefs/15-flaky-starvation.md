# Brief 15: the flaky scan starves the crew (found in a real rehearsal)

## Commands (important)
Any shell command over 30 seconds kills this session. Never run vitest directly; `npx` is blocked.
- `node ../tirion-tools/job.mjs test tests/foo.test.ts` starts tests and waits up to 20 seconds.
- One helper call per shell command, never chained. On STILL RUNNING call
  `node ../tirion-tools/job.mjs wait`, repeat until FINISHED. If it says RUNNER DOWN, stop and report it.
- Your own scripts can also run long. Put them in `.tirion/tmp-verify/` and run them the same way:
  `node ../tirion-tools/job.mjs test .tirion/tmp-verify/name.mjs`. Never run them directly.
Pass `yield_time_ms: 30000` on those calls, on `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`,
and on the build (`node node_modules/typescript/bin/tsc -p tsconfig.json`), which some tests need.
Do not run the full suite; the reviewer does after each brief.

## What happened
A real 35-minute run with the settings planned for the night: after 18 minutes the crew had tried no fix and opened
no PR. `scoutTools.listFindings` runs the complete flaky detection (6 suites, 20 runs each, plus timezone variants)
before it returns anything. That takes longer than the 15-minute schedule, starts over after a kill, and repeats on
every scheduled tick until `--max-tasks` is used up. The run log showed nothing but "controller alive", and the time
was counted as repair time. Unit tests missed it because they pass a fake `flakyDetector`.

## Build
1. Scout returns SonarQube findings (both lanes) without waiting for flaky detection.
2. Flaky detection becomes Watcher work in small pieces: one suite and timezone per turn, a few runs at a time,
   added to the durable cumulative counts per suite, commit and timezone that `ShiftExtras.flakyRound` already keeps.
   Use one source of counts, not two. A kill loses at most the piece in progress. This must also work without
   `--watch`; then it stops once each suite has `--flaky-runs` runs.
3. When a suite has at least `--flaky-runs` runs at the current commit and is classified flaky, the Watcher hands it
   to Scout once. Scout diagnoses it and creates the job, or records a diagnosis for a person when the cause is
   inside an existing test file, as today. Record the diagnosis in the ledger so the Morning Report shows it.
4. Fairness: when both are waiting, repairs and Watcher work take turns. A scheduled tick must never be able to
   stop drift steps, flaky pieces, SonarQube polls or Fixer jobs from getting their turn.
5. A tick that finds nothing new is cheap: no test runs, and at most one SonarQube read and one GitHub list.
   `openPrFor` must not call GitHub once per finding; list open PRs once per tick.
6. Flaky work counts as flaky time. Scout and long steps log one readable line when they start and when they end,
   with the duration and what was found.

## Tests
- A loop test with a slow fake suite runner and a fake clock over a simulated 6 hours: Fixer, drift, polls and flaky
  pieces all make progress, and no kind of work waits longer than a stated bound.
- A kill during flaky detection resumes with counts intact. A flaky suite is handed over once per commit.
- A quiet tick makes no test runs, and the call counts in item 5 hold.
- At least one test must use the real `detectFlakySuite` or its replacement on a tiny real suite.

## Rules
- Do not edit `umami-reference`, the other worktrees, or any state directory. No paid runs, pushes or GitHub writes.
- Do not weaken checks. Files in `src/crew/` stay under 300 lines. Typecheck passes. Commit each item.
- Finish with what you built, test results and open doubts.
