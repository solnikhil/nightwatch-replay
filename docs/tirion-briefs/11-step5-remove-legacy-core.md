# Brief 11: Step 5 (Part 1) — delete legacy core (`pipeline.ts`, `shift-runner.ts`)

Brief 10 is accepted. Now carry out the code deletion part of step 5 from `docs/omega-crew-plan.md`: remove the old
single-loop core (`src/pipeline.ts` and `src/shift-runner.ts`) and `--legacy` so the 6-role Omega crew under
`src/crew/` is the only runtime core.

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

## Part A: Brief 10 open doubt (one small fix first)
1. **Always record reused crew PRs in the ledger (`src/crew/roles/publisher.ts`, `src/crew/tools/publisher-tools.ts`):**
   If the controller dies after GitHub creates a draft PR but before `stagePrCandidateIdempotent` runs, the retry
   reuses the PR without recording it in the ledger, so `drift` could miss it. Ensure that whenever Publisher
   reuses an existing open crew PR on `publishBranch(jobId)` at `commit`, it also records the PR candidate
   idempotently in the ledger (`stagePrCandidateIdempotent`). Add a unit test in `tests/crew-tools.test.ts`.

## Part B: extract small shared helpers, then delete `pipeline.ts` and `shift-runner.ts`
1. **Extract the three reusable helpers still needed by the crew and tools** (each small, < 300 lines, clean
   SonarQube quality):
   - `prepareStageTwoEvidence` (used by `src/crew/tools/fixer-tools.ts`) -> move to `src/evidence-prep.ts`.
   - `buildPrBodyMarkdown` (used by `src/e2e-replay.ts` and tests) -> move to `src/pr-markdown.ts`.
   - `deriveDeterministicTaskId` (used by `src/crew/tools/scout-tools.ts` for deduplicating existing open PRs on
     `solnikhil/umami` #1–#32) -> move to `src/crew/tools/shared.ts` (or a small helper module).
2. **Delete `src/pipeline.ts` and `src/shift-runner.ts`.**
   - Remove `export * from './pipeline.js'` and `export * from './shift-runner.js'` from `src/index.ts`, and
     re-export the extracted helpers + `src/crew/` entrypoints cleanly from `src/index.ts`.
   - In `src/cli.ts`: remove `--legacy` from `shift` (the crew is the only shift runner; keep `--crew` as a
     harmless no-op flag or remove legacy-only help lines), and route `run` through `runCrewShift` (with
     `maxTasks: 1`, single-run mode) or remove unused legacy imports so `src/cli.ts` has zero legacy references.
   - In `src/preflight.ts`: remove `acquireControllerLock` (imported from `pipeline.ts`); the crew lease check
     (`checkCrewState` / `RunLease.liveOwner`) is now the single controller-lock check. Keep all other preflight
     checks intact.
   - In `src/omega-checkpoints.ts`: keep only what is actually used by `receipt.ts`, `morning-report.ts`,
     `report-server.ts`, `recovery-proof.ts`, `e2e-replay.ts`, `verifier-tools.ts`, and `cli.ts` (do not break
     receipt verification or existing legacy receipt reading).

## Part C: update tests (keep tool tests and >= 80% coverage, remove dead legacy-loop tests)
- **Delete pure legacy-loop tests already superseded by `crew-*` tests:**
  - `tests/kill-resume.test.ts` (replaced by `crew-kill-controller`, `crew-kill-roles`, `crew-kill-reporter`,
    `crew-recovery`).
  - `tests/controller-boundary.test.ts` (replaced by `crew-shift-lease` and `crew-durable`).
- **Keep every reusable tool test and update only the calls to deleted `runNightwatchPipeline` /
  `runOvernightShift` / `acquireControllerLock`:**
  - `tests/scheduler.test.ts`: keep all `spend-pacing`, `rate-limit`, `ledger-store`, `deriveDeterministicTaskId`
    tests; remove only the tests that call deleted `runOvernightShift`.
  - `tests/watch-shift.test.ts`: keep all `ShiftExtras`, `applyFlakyRound`, `pickFlakyTarget`, `summarizeFlakyCount`,
    and `watch-state` tests; remove only the legacy `runOvernightShift` loop tests (covered by `crew-shift-extras`
    and `crew-watch`).
  - `tests/demo-readiness.test.ts`: keep all `preflight`, `recovery-proof`, `e2e-replay`, `buildPrBodyMarkdown`
    tests; update `acquireControllerLock` to `RunLease.acquire` and retarget/remove the single legacy
    `runOvernightShift` call.
  - `tests/work-lanes.test.ts`: keep all Lane A / Lane B / provenance / diff-policy / `authorAdditiveTestWithTirion`
    / `detectFlakySuite` / `diagnoseFlakySuite` tests; retarget the pipeline/shift calls to `prepareStageTwoEvidence`
    + `runDifferentialReplay` or `runCrewShift`.
  - `tests/ci-coverage.test.ts`, `tests/milestone2-unit.test.ts`, `tests/nightwatch.test.ts`: keep all tool tests
    (`umami-analyzer`, `sonar-scout`, `sonar-gate`, `github-publisher`, `win-process-tree`, `verifier`, `receipt`,
    `report-server`, `tirion-runner`); retarget the deleted `runNightwatchPipeline` calls to `runCrewShift` (or
    direct tool calls) so we keep strong coverage (>= 80% LCOV across `src/**/*.ts`).
- Ensure `grep`/`Select-String` finds zero remaining imports of `pipeline.js` or `shift-runner.js` anywhere in
  `src/`, `tests/`, or `tools/`.

## Rules
- No paid Tirion runs from code or tests, no pushes, no GitHub or SonarQube writes.
- Do not weaken any checks or evidence-integrity guards. No finding- or PR-specific code.
- Keep all new files under 300 lines and clean for SonarCloud (0 issues, no backtracking regexes).
- `tsc --noEmit` and `tsc` (`npm run build`) must both pass cleanly. Commit after each logical step.
- Finish with what you built/deleted, test results, and any open doubts. If you run out of room, stop at a clean
  commit and say what is left.
