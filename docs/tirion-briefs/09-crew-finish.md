# Brief 9: finish the crew (Reporter and switch-over)

Your work so far is accepted. A real local trial of `shift --crew` fixed three SonarQube findings end to end, with
readable handoffs. Finish what brief 8 left open.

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

## Part A: review findings, each with a test
1. Scheduled Scout ticks: `maxJobs` counts jobs that were already handed out, so every later tick returns the same
   first jobs and never reaches new ones. Skip jobs that already have a record, and make `--max-tasks` a limit for
   the whole run.
2. Drift alarms are kept in memory between `driftStep` (which records the outcome) and the send. A kill there loses
   the alarm for good. Send from the recorded drift outcomes instead, and send each one once.
3. Test the real `ShiftExtras` wiring in `src/crew/tools/shift.ts` with real temp git repositories, no network.
4. A PR that passes on a later recheck must not keep its old "blocked" line. Report each PR's latest state, with its
   history below it.
5. Item A5 of brief 8: record the final SonarQube gate as its own commit-bound record that reports use.
6. Idle and repair time are totalled in every run, not only with `--watch`.

## Part B: Reporter and switch-over
- Reporter writes the existing Morning Report (HTML and JSON) from recorded state only, plus a section showing the
  crew: each job's path from role to role, rejections with reasons, and pauses. Problems come first.
- `--runs-dir` exports the readable run log, summary and Morning Report, with the existing redaction.
- Make the crew the default for `shift`, and keep `--legacy` only until step 5. `preflight`, `drift` and
  `recovery-proof run` (including `--kills 2`, all five invariants) work on the crew's state. `recovery-proof` reports
  PASS only when every planned kill happened; otherwise it says how many of them did.
- Process checks count only Tirion processes started by this run, not every `tirion.exe` on the machine.

## Rules
- No paid Tirion runs from code or tests, no pushes, no GitHub or SonarQube writes.
- Do not weaken checks. No finding- or PR-specific code. No sample data in `src/`. Crew files under 300 lines.
- Real process-tree kill tests for Watcher and Reporter. Typecheck passes. Commit after each item.
- Finish with what you built, test results and open doubts. If you run out of room, stop at a clean commit and say
  what is left.
