# Brief 7: review fixes, then build step 3 (the first four roles)

Steps 1 and 2 are accepted. Fix the review findings first, commit, then do step 3 of `docs/omega-crew-plan.md`.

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
1. `runController` ends the run on the first error from `step`. One bad job must not end the night. Log the
   error with its role and job, back off, and continue. Stop only after a configurable number of consecutive
   failures (default 10), and let the caller mark the job that caused it as needing a person.
2. `classifyVitestRun` matches `ENOENT`, `EPERM` and similar anywhere in the output before it looks at the
   result. A genuine failed test that prints one is hidden as `not_run`, and so is a passing run. Read
   vitest's own summary first: failed tests are `fail`; passed tests with exit 0 are `pass`; use the environment
   rule only when no test result was reported.
3. `CrewBudget.append` after a kill that tore the last line glues the new row onto it, and both are lost, which
   undercounts spend. Start on a fresh line when the file does not end in one. If a torn line may have been a
   reservation, charge one full per-job cap for it. Check `runlog.ts` for the same gluing.
4. `receiptPublicOutcome` reads old receipts from the boolean alone, so ten old receipts still read as `pass`.
   Where the matching replay row is available, use its stored summary. Where it is not, say "unknown (old
   receipt)" rather than pass.
5. Mailbox: a delivery that uses up `maxDeliveryAttempts` must become a visible `needs_human`, not disappear.
   Renew the claim while a role works longer than its lease.

## Part B: Scout, Fixer, Verifier, Publisher
Follow the plan's roles table, with these points:
- Each role is one file with one `handle(message, context)` entry and its tools passed in, so tests use fakes.
- A wait is stored state, never a sleep. While Publisher waits for SonarQube on one PR, the crew works on others.
  Store the first poll time and next poll time so a restart keeps the original limit.
- Keep the three work lanes and their evidence and provenance labels. Reuse the existing tool modules for the
  actual work. Take logic from the old pipeline only where it is right, and write it for this design.
- Verifier runs from a clean checkout of the commit and trusts nothing Fixer says, including its test results.
- The PR body states the evidence kind, exactly which public tests ran or that none did, and the SonarQube state.
  "public tests pass" appears only with a real `pass` and the file names.
- Reuse an open PR for the same finding without spending. Never touch PRs the crew did not open.
- `shift --crew` runs it; without the flag the old core still runs.
- Log each handoff in one readable line: time, from, to, job, what was handed over, and why.

Tests: every role with fakes and call counters, the full path from finding to blocked or ready PR, one rejection
that is retried once and then goes to a person, never-analysed handling, and real process-tree kills for Scout,
Fixer before and after its commit, Verifier, and Publisher before push, after push and while waiting.

## Rules
- No paid Tirion runs from code or tests, no pushes, no GitHub or SonarQube writes.
- Do not weaken checks. No finding- or PR-specific code. No sample data in `src/`. Crew files under 300 lines.
- Typecheck passes. Commit after each finding in part A and each role in part B.
- Finish with what you built, test results and open doubts. If you run out of room, stop at a clean commit and say
  what is left.
