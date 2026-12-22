# Brief 10: CLI switch-over, preflight, drift, recovery-proof, and scoped Tirion PIDs

Brief 9 is accepted. Now switch the CLI over to the Omega crew as default and make `preflight`, `drift`, and
`recovery-proof` work cleanly on the crew's state (keeping `--legacy` only until step 5 deletes the old core).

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

## Part A: Brief 9 follow-up + CLI switch-over (`shift`, `preflight`, `drift`)
0. **Expired lease PID-reuse safety (`src/crew/lease.ts`):** In `liveHolder(current, now)`, check
   `if (current.expiresAtMs <= now) return false;` **before** checking `isProcessAlive(pid)`. Otherwise, if a
   crashed controller's PID is later recycled by Windows after a reboot, Nightwatch would refuse to start forever
   even after the lease expired (and an old local controller whose lease expired already aborts itself on `renew()`
   because `held()` checks `expiresAtMs > now`). Update the lease test in `tests/crew-durable.test.ts` accordingly.
1. **Crew as default for `shift`:** Make `shift` run `runCrewShift` by default. Keep `--crew` as a harmless
   accepted flag for compatibility, and add `--legacy` as the temporary escape hatch for `runOvernightShift` until
   step 5 deletes `shift-runner.ts` and `pipeline.ts`. Keep rejecting unsupported flags loudly rather than ignoring
   them silently.
2. **`preflight` on crew state:** Keep all existing checks (Tirion CLI & provider, GitHub scopes, SonarCloud API,
   disk space, clean repo baseline, read-only Windows power settings, budget config, drift/watch checks) and add
   crew state checks:
   - `STOP` file absent.
   - Controller lease (`controller.lease`) not held by a live controller (using `RunLease` / same dead-PID rule).
   - Mailbox and journal files in `<stateDir>` open cleanly (when resuming an existing state dir).
3. **`drift` command:** Keep `drift` working cleanly on crew state dirs as well as legacy receipt dirs.

## Part B: `recovery-proof` on crew state and scoped Tirion process tracking
1. **Scoped Tirion PIDs (this run only):**
   - Never treat every `tirion.exe` process on the machine as an orphan of this shift (e.g. a separate Tirion build
     session may be running simultaneously).
   - Track the PIDs of Tirion processes started by this run (e.g. in `<stateDir>/active-tirion-pids.json` or via
     `ProcessTreeRegistry` hooks plus live descendants of the controller PID).
   - Both `preflight` and `recovery-proof` (`no_orphan_processes`) check only Tirion PIDs started by this run
     (and descendants of its controller PID). Add a unit test proving an unrelated process is not miscounted.
2. **`recovery-proof run` / `snapshot` / `verify` on crew state (including `--kills 2`):**
   - Support reading crew state alongside legacy state so `recovery-proof` works on the default crew `shift`:
     - Run metadata (`runId`, `startedAtMs`, `deadlineMs`, `resumeCount`) -> `shift_deadline_preserved`.
     - `budget.jsonl` (settled + unsettled reservations, torn reservations, cap check) -> `no_double_charged_reservations`.
     - `mailbox.json`, `journal.json`, `controller.lease`, and ledger PRs / `crew-tools/verified` ->
       `no_duplicate_prs` and `interrupted_run_recovered` (a claimed delivery or interrupted step from before the
       kill is recovered/reclaimed, with no stuck claims or dead leases left behind).
     - Scoped Tirion PIDs + controller process tree -> `no_orphan_processes`.
   - **Honest partial-kill verdict:** `recovery-proof` reports `passed: true` (`PASS`) **only** when
     `executedKills === plannedKills` AND every kill cycle passes all 5 invariants. If the shift exits early and
     fewer than `plannedKills` kills happened, `passed` MUST be `false` and the Markdown/JSON report must state
     explicitly how many kills executed (e.g. `1/2 planned kills executed — FAIL`).
3. **Tests:**
   - Unit tests for crew-default `shift`, `--legacy` escape hatch, `preflight` crew checks, partial-kill FAIL
     verdict (`1/2` kills -> `passed: false`), and scoped Tirion PID check.
   - Real end-to-end `recovery-proof run --kills 2` test on the default crew `shift` with fake tools / local mode
     verifying both kills execute and all 5 invariants PASS.

## Rules
- No paid Tirion runs from code or tests, no pushes, no GitHub or SonarQube writes.
- Do not weaken checks. No finding- or PR-specific code. No sample data in `src/`. Crew files under 300 lines.
- Keep CI coverage >= 80% and 0 SonarCloud issues.
- Typecheck and build pass (`tsc --noEmit` and `tsc`). Commit after each item.
- Finish with what you built, test results, and open doubts. If you run out of room, stop at a clean commit and
  say what is left.
