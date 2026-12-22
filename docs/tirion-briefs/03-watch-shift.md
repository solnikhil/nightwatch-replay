# Brief 3: a shift that keeps doing useful work until its deadline

## How to run commands in this session (important)
Any shell command that runs longer than 30 seconds kills this session. Never run vitest directly, and
never use `then_run` with a test. Run tests only through this helper, named files only:
- `node ../tirion-tools/job.mjs test tests/drift-lane.test.ts` starts the tests and waits up to 20 seconds.
- One helper call per shell command; never chain two.
- If it prints STILL RUNNING, call `node ../tirion-tools/job.mjs wait`, and repeat until FINISHED.
Pass `yield_time_ms: 30000` on those calls and on `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`.
`npx` is blocked. Do not run the full suite; the reviewer does. The helper sends a request to a test runner that the reviewer keeps running outside your session, so it
survives your shell calls. If it says RUNNER DOWN, stop and report it; do not run tests another way.
Do not run `npm run build` or touch `.nightwatch-drift-20261222c/`: a long run is using `dist/`.

Status: item 1 is committed (1fe23fe, 6296b78) and the reviewer ran both drift test files on it: 28 of 28
pass. Your new tests for the base control, the wording and the shared cache are written in the working tree
but uncommitted: run that file, fix what fails, commit. One speed problem remains, measured by the
reviewer: `checkDrift` filters `publicTestFiles` with one `git cat-file` process per file before the
carried-forward check. Do that lookup only when tests are about to run or an outcome needs it. Then do
items 2 to 7. Commit after each item, so little is lost if the session drops.

## Problem
The last 6-hour shift stopped after 2.5 hours with `stopped_queue_exhausted`. The queue of new fixes ran
out, but real work remained: upstream kept moving under 31 open PRs, and the flaky-test estimates came
from only 20 runs each.

Read first: src/shift-runner.ts (runShiftLoop, runLaneBSuiteTask, resume logic), src/drift-command.ts,
src/drift-lane.ts, src/lane-b-flaky-test.ts, src/morning-report.ts, src/morning-report-html.ts,
src/recovery-proof.ts, src/cli.ts.

## Build
1. **Finish the drift verdicts.** `tests/drift-verdicts.test.ts` is written, uncommitted and passing (all 36
   drift tests pass): commit it first. Then fix, with tests:
   - Benchmark control: before `obsolete` or `still_valid` by `function_benchmark`, the original base
     function must be slow under the same probe. If it is not, the inputs do not trigger the defect there,
     so fall back to text comparison and say why. Cache the base result per PR.
   - A text-comparison record says "nothing was executed" even when public tests then ran. The reason and
     the `executed` flag must agree, and say which part was text and which was tests.
   - Speed: a carried-forward step costs about 0.9 s because each PR starts several git processes. Compute
     the upstream step's changed files once and share them across PRs, and compute each PR's files once.
2. **Drift lane in the shift**, enabled by `--receipts`, `--upstream-url` and `--upstream-ref`. Reuse the
   drift command's loading and mirror code; do not copy it. Interleave it with the other lanes, one
   upstream step at a time, so heartbeats, stop conditions, the deadline and aborts keep working. It costs
   no Tirion budget and must not wait for spend pacing. PRs opened during this shift join it.
3. **`--watch`.** When no other work is left, stay on shift until the deadline:
   - fetch upstream again every `--watch-interval-min` (default 15) and check any new steps;
   - between fetches, rerun flaky-lane suites in rotating rounds. Add each round to the cumulative counts
     for that suite, commit and timezone, and recompute the interval. Never mix commits or timezones.
   - when neither has work, wait with heartbeats that say `watch_idle`.
   A fetch failure is logged and retried at the next interval; it never ends the shift.
   Without `--watch`, today's `stopped_queue_exhausted` behaviour stays exactly as it is.
4. **Honest time accounting.** Record how long the shift spent on repairs, drift checks, flaky reruns and
   idle waiting. The run log and Morning Report show all four. Idle time is never described as work.
   Historical upstream commits checked as backlog are labelled backlog, separate from commits that arrived
   during the shift.
5. **Morning Report:** a drift section placed first when any PR needs a human (`broken`, `conflict`,
   `obsolete`), with the upstream commit that caused it. Then still-valid PRs, then unchanged ones as one line.
6. **Crash safety:** a killed shift resumes with cursors, cumulative flaky counts and time accounting
   intact, and counts no round twice. The new flags must pass through `recovery-proof run` and `preflight`.
7. **`runs/` export:** at shift end, write the readable run log, a short summary, and the Morning Report to
   `--runs-dir` if given. Redact absolute home paths and anything matching the existing secret patterns.

## Tests: `tests/watch-shift.test.ts`
Injected clock, sleep and fetch, real temp git and SQLite. Cover each numbered item, including kill and
resume in watch mode, fetch failure, a new upstream commit arriving mid-shift, and unchanged behaviour
without `--watch`.

## Rules
- Do not edit or delete existing tests or weaken checks. No PR- or finding-specific code.
- The shift still never merges, closes or marks PRs ready because of drift; it only reports.
- If src/shift-runner.ts needs much new code, put it in a new module.
- Typecheck passes. Commit in small, clear steps. Do not push.
- Finish with what you built, test results and open doubts.
