# Brief 4: two fixes to the run log

## How to run commands in this session (important)
Any shell command that runs longer than 30 seconds kills this session. Never run vitest directly.
- `node ../tirion-tools/job.mjs test tests/watch-shift.test.ts` starts tests and waits up to 20 seconds.
- One helper call per shell command; never chain two.
- If it prints STILL RUNNING, call `node ../tirion-tools/job.mjs wait`, and repeat until FINISHED.
Pass `yield_time_ms: 30000`. If the helper says RUNNER DOWN, stop and report it. `npx` is blocked.
Do not run `npm run build` or the full suite; the reviewer does.

## Fix, with tests in `tests/watch-shift.test.ts`
1. `runShiftLoop` tracks `runLaneBSuiteTask` as `repair` time. Its detection reruns are flaky-rerun time.
   Only a Tirion repair session inside that task, and its verification, is repair time.
2. Drift steps, fetches and flaky rounds can run for minutes with no heartbeat, which leaves gaps in the
   run log. Emit heartbeats at the normal interval while they run, naming the current step or suite. Stop
   the timer in every exit path.

## Rules
Do not edit or delete existing tests or weaken checks. Typecheck passes. Commit each fix. Do not push.
