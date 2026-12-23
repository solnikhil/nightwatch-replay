# Brief 19: fix the 4 failing tests after Briefs 16–18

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

## What failed in the full test suite (340 passed, 4 failed)
1. `tests/crew-watch.test.ts:146`:
   The 6-hour fairness test asserts `/step_end SonarQube poll for PR #4 \(60000 ms\): SonarQube analysis pending/`,
   whereas Brief 18 changed the publisher log for an inconclusive poll to `SonarQube gate not yet conclusive; poll rescheduled`.
   Inspect whether the publisher log or the test expectation should match the new `not_checked` / `pending` semantics
   from Brief 18 (do not weaken the check — if a real `pending` vs `not_checked` distinction belongs in the log, keep it honest).
2. `tests/crew-time.test.ts:26`:
   Fails on `expect(log).toMatch(/step_end Scout tick \(run start\) \(\d+ ms\): found 0 Sonar candidate\(s\); admitted 0/)`.
   Inspect what `crew-time.test.ts` actually logs under the fake clock (`clock = 1000`, `deadlineMs = 1050`) after Brief 16's
   deadline abort/accounting changes and fix the underlying bug or stale fixture assertion.
3. `tests/crew-shift-resume.test.ts`:
   `reuses the first shift deadline and increments the persisted resume count after SIGKILL` timed out in 45000ms.
   Inspect `tests/fixtures/crew-shift-resume-child.ts` and why the child process hangs or fails to exit cleanly after
   Brief 16/18 changes, and fix the real cause (do not just bump the timeout if there is a hang/deadlock).
4. `tests/nightwatch.test.ts:424`:
   `expect(omegaProof?.passed).toBe(true)` received `false` when `summary.sonar?.status === 'not_checked'`.
   Inspect where `omegaProof` is recorded in the tool chain and why switching from `unavailable` to `not_checked`
   caused `omegaProof.passed` to become `false`, and fix it consistently.

## Rules
- Do not edit `umami-reference`, the other worktrees, or any state directory. No paid runs, pushes or GitHub writes.
- Do not weaken checks. Files in `src/crew/` stay under 300 lines. Typecheck and build pass.
- Verify all 4 failing test files pass individually via `job.mjs`. Commit your fixes cleanly.
- Finish with what you fixed, test results, and any open doubts.
