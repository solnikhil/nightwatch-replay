# Brief 6: crew rewrite, build steps 1 and 2

Your plan `docs/omega-crew-plan.md` is approved with the changes below. Do steps 1 and 2. Do not start roles.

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

## Changes to the plan
1. Resolve every VERIFY item against the installed package with small throwaway scripts, and read cookbook 39,
   41, 43, 45 and 46 properly. Update the plan with what is true. Do not leave a VERIFY behind.
2. The mailbox must survive a kill during a write. If `FileAgentMailboxStore` does not replace its file
   atomically, use a SQLite-backed Omega store or say exactly what you did instead.
3. A spawn error or timeout in tests is not a test failure of the candidate. Use `not_run` with the reason, so
   that a broken environment never rejects a good fix or reads as a pass.
4. SonarQube facts from today: `api/project_pull_requests/list` lists PRs 18 to 31 with no `status`, `commit` or
   `analysisDate`, while analysed PRs have all three. On GitHub the `sonarqubecloud` check suite for them stays
   `queued` for hours. Treat that as `never_analysed`, not `pending`, once the bounded wait ends.
5. Spend: a session with no recorded result stays charged at its full reservation, as you wrote. A crash retry
   needs a new reservation inside the same nightly cap.
6. Keep these working features in the design: the three work lanes (public-test findings, additive regression
   tests, flaky suites) with their provenance labels, `--receipts`, `--upstream-url`, `--upstream-ref`, `--watch`,
   `--runs-dir`, time accounting, and two scheduled random kills in `recovery-proof run`.
7. The readable log of a real run is exported to `runs/` in the repo and committed by a person. Live state stays
   ignored.
8. Existing receipts, ledgers and evidence files are history. Read them; never rewrite them.
9. Step 5's real overnight run is started by the reviewer, never by you. No paid Tirion runs from code or tests,
   no pushes, no GitHub or SonarQube writes.

## Rules
- Tests that asserted the false "no files means pass" behaviour may change; list each one and why.
- No finding- or PR-specific code. No sample data in `src/`. Keep `src/crew/` files under 300 lines.
- The old core keeps working in this brief. Typecheck passes. Commit in small steps.
- Finish with what you built, test results and open doubts.
