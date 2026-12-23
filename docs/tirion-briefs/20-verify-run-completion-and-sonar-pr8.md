# Brief 20: complete `-verify` Omega durable runs after receipt issuance + fix 2 SonarCloud PR #8 issues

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

## Part A: `-verify` durable runs stay permanently `queued` and fail `recovery-proof`
### What happened in the live 6.5-hour shift (`crew-20261223002341270`)
- Three PRs (#37, #38, #39) were verified and published cleanly before Kill Cycle #1 fired at 43.38 min.
- In `src/crew/tools/verifier-tools.ts` (`writeReceipt`), `OmegaCheckpointEngine.open(stateDir)` calls
  `omega.ensureRun("${jobId}-verify", ...)` which inserts a `DurableRunRecord` with `status: 'queued'`
  into `omega-durable-runs.sqlite`, issues the commit-bound receipt, and **never marks the durable run
  succeeded and never calls `omega.close()`**.
- When Kill Cycle #1 fired at 43.38 min, `recovery-proof` saw those three already-completed `-verify` runs
  still in `status: 'queued'`, waited the full 1200s recovery bound for them to leave `'queued'`, and then
  declared `interrupted_run_recovered: FAIL` (`stuckRunning=3`) and exited with code 1, aborting the shift.

### Build
1. Add a completion helper on `OmegaCheckpointEngine` in `src/omega-checkpoints.ts` (using `SqliteDurableRunStore`'s
   real status transition API — check `@future-agi/omega-core` types) so a verified durable run transitions cleanly
   to terminal `'succeeded'` with a checkpoint/reason recording the issued `receiptId`.
2. In `src/crew/tools/verifier-tools.ts` (`writeReceipt`), wrap the `omega` usage in `try { ... } finally { omega.close(); }`,
   and mark `${jobId}-verify` as `'succeeded'` immediately after `issueCommitBoundReceipt` succeeds (so a completed
   verification never remains `'queued'`, and the SQLite handle is always closed).
3. Add a regression test verifying that:
   - After `verifier-tools.writeReceipt` succeeds, the `${jobId}-verify` record in `omega-durable-runs.sqlite` has
     `status === 'succeeded'` (not `'queued'`).
   - A `recovery-proof` check after a kill on a state directory containing already-verified jobs does NOT treat
     those `-verify` records as stuck/interrupted runs.

## Part B: fix the 2 SonarCloud issues on PR #8 (coverage is already 88.8%, 0% duplication)
1. `typescript:S8786` in `src/sonar-settings.ts:19`:
   "Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking."
   Replace the backtracking trailing-slash regex with a linear-time loop/slice helper (no regex backtracking).
2. `tssecurity:S8707` in `src/sonar-compiler-worker.ts:8`:
   "Path Traversal via file path" from CLI argument `evidenceDir`.
   Validate/constrain `evidenceDir` safely (e.g., resolve and verify it is an existing directory under an allowed
   state/temp root or sanitize the filename/target path so Sonar's taint rule is cleanly satisfied without weakening
   functionality). Verify all existing compiler-worker tests pass.

## Rules
- Do not edit `umami-reference`, the other worktrees, or any state directory. No paid runs, pushes or GitHub writes.
- Do not weaken checks. Files in `src/crew/` stay under 300 lines. Typecheck and build pass. Commit each item.
- Finish with what you fixed, test results, and any open doubts.
