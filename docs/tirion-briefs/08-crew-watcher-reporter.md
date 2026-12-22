# Brief 8: review fixes, then build step 4 (Watcher, Reporter, switch-over)

Brief 7 is accepted. Fix the review findings first, then do step 4 of `docs/omega-crew-plan.md`.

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
1. A provider usage limit or rate limit (Claude, GitHub, SonarQube) must not fail a job. `src/rate-limit.ts` and the
   old `handleProviderOrGitHubLimit` recognise these. Settle the real spend, store a "not before" time for that
   service, give the job back unharmed, and let roles that do not need the service keep working. When the limit is
   lifted the job runs with its attempts intact. Show the pause in the run log and report.
2. A Verifier evidence check that is `not_run` because of the environment must not send the job back to Fixer for a
   paid retry. Retry the verification a bounded number of times, then hand it to a person. Only a real `fail`
   goes back to Fixer.
3. Marking a PR ready needs `--allow-promote-ready`. Without it, a PR that passes everything stays a draft and the
   report says "ready for review, left as draft".
4. `--crew` silently ignores some `shift` flags. Support each flag or reject it with a clear message.
5. The receipt's SonarQube field stays `unavailable` after the gate passes. Record the final gate as its own
   commit-bound record and let reports use it. Do not rewrite the receipt.

## Part B: Watcher
- On a schedule, using Omega's durable schedule: fetch upstream, run one drift step at a time (`DriftStepper`), rerun
  flaky suites in rounds, and recheck `never_analysed` or pending PRs at a long interval.
- Ask Scout for more work on a schedule, so new SonarQube findings are picked up during the night.
- When a drift check says `broken`, `conflict` or `obsolete`, tell Reporter. The Watcher changes no code or PR.
- Carry over from `src/watch-shift.ts`: `--watch` until the deadline, backlog versus arrived commits, cumulative
  flaky counts, the four time totals, and heartbeats during long work. Idle time is never called work.

## Part C: Reporter and switch-over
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
