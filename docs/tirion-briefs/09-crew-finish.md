# Brief 9: crew hardening, Reporter, and `--runs-dir`

Your work through brief 8 is accepted (`crew-kill-roles`, `crew-watch`, `crew-tools`, `crew-limits`, `crew-roles`,
`crew-durable`, `crew-honest` all verified). This brief covers all review findings (including five crash-recovery and
recheck bugs found in audit) plus the Reporter and `--runs-dir` export. The CLI default switch-over and
`recovery-proof` retargeting come next in brief 10, so each session stays inside context cleanly.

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

## Part A: review findings and crash-recovery fixes (each with a test)
1. **Scheduled Scout ticks and `--max-tasks`:** `scout.handle` currently counts jobs already handed out so later
   scheduled ticks return the same first jobs and never reach new ones. Skip findings that already have a `'job'`
   record in the journal (as well as `'published'`), and make `--max-tasks` a cap across the whole run (counting
   jobs already recorded in this run, not per tick).
2. **Durable drift alarms:** `Watcher` keeps `this.alarms` in memory between `driftStep` (which writes drift
   outcomes to the ledger) and `send`. A kill between the two loses the alarm for good. Send drift alarms
   (`broken`, `conflict`, `obsolete`) from the recorded drift outcomes in the ledger instead, with deterministic
   idempotent delivery IDs so each alarm is sent once and survives kills.
3. **Real `ShiftExtras` wiring test:** Test the real `ShiftExtras` wiring in `src/crew/tools/shift.ts` with real
   temp git repositories and no network (drift steps and flaky rounds).
4. **Commit-bound SonarQube gate records and recheck outcomes (A4 + A5):**
   - `publisher.poll` currently calls `record(context, jobId, 'outcome', { pr, commit, sonar })`. Because
     `CrewJournal.step` replays the first recorded result forever, a later Watcher recheck that transitions
     `never_analysed`/`pending` to `passed` never updates the journal outcome.
   - `publisher-tools.ts` also keeps `gates` in an in-memory `Map`, which is lost across restarts.
   - Fix both: persist every SonarQube gate evaluation as a commit-bound record on disk (keyed by PR and commit,
     never rewriting the commit-bound receipt), let `markReady` and reports read the latest commit-bound gate for
     `(pr, commit)`, and record recheck outcomes cleanly without colliding on a single immutable `'outcome'` step.
   - In reports, show each PR's **latest** state (so a PR that passes on a later recheck never keeps its old
     "blocked" headline), with its full history below it.
5. **Time totals in every run:** Record idle and repair time (and drift/flaky when active) in `watch-state.json`
   in every crew run, not only when `--watch` or a drift lane is configured, so the Morning Report always has
   honest time accounting.
6. **Dead-PID lease takeover and prompt stale-claim recovery (`src/crew/lease.ts`, `src/crew/mailbox.ts`):**
   - Store `pid` and `host` (`os.hostname()`) in `controller.lease`. When `expiresAtMs > now()`, if the lease is
     from the same host and `pid` is a different process that is no longer alive (`!isProcessAlive(pid)` from
     `src/win-process-tree.ts`), move the dead lease file aside immediately via `renameSync` and take over. Still
     refuse any live controller on the same host, or any unexpired lease from another host or without a `pid`.
   - Update `tests/crew-kill-controller.test.ts` to test live-controller refusal AND immediate takeover after
     `SIGKILL` (no 3-minute stall when `recovery-proof` or Task Scheduler restarts right after a crash).
   - Use a shorter default `claimLeaseMs` for `shift` (e.g. `30_000` ms, renewed by `keepAlive` every `10_000` ms)
     so a killed role's delivery is reclaimed promptly via Omega's claim expiry instead of waiting 3 minutes.
7. **Acquire controller lease before mutating state (`src/crew/crew.ts`, `src/crew/tools/shift.ts`):**
   - Currently `shift.ts` (`openRun`) mutates `crew-run-id`, rotates `budget.jsonl`, and deletes `shift-start`, and
     `crew.ts` sends the initial Scout `tick` to `mailbox.json`, *before* `runController` acquires `RunLease`. A
     rejected second controller therefore corrupts state before throwing `LeaseHeldError`.
   - Acquire or verify the controller lease before `openRun` mutates any file and send the initial Scout tick inside
     `runController` (e.g. via an `onStart` hook) only after the lease is held. Test that a second live controller
     leaves `mailbox.json`, `budget.jsonl`, `shift-start`, and `crew-run-id` untouched.
8. **Preserve shift deadline and `resumeCount` across crash restarts (`src/crew/tools/shift.ts`):**
   - Currently `shift.ts` computes `deadlineMs = Date.now() + durationMs` on every launch, stretching the deadline
     after every crash.
   - Persist `{ runId, startedAtMs, deadlineMs, resumeCount }` atomically in `<stateDir>` for an active run. On
     resume of an active run, reuse the original `startedAtMs` and `deadlineMs` and increment `resumeCount`. Test
     that a crash restart preserves the original deadline and bumps `resumeCount`.
9. **Lane A authoring rate-limit retry `runId` (`src/crew/tools/fixer-tools.ts`):**
   - Currently `fixer-tools.ts` tracks `author-limited` (`cutOff`) and computes
     `authorRun = `${jobId}_lane_a_author_${cutOff}``, but still passes `runId: input.jobId` to
     `prepareStageTwoEvidence`, so `authorAdditiveTestWithTirion` reuses `${jobId}_lane_a_author` (hitting
     `maxAttempts: 1` and leaving `spent(authorRun)` at 0).
   - Plumb the retry run ID cleanly (keep `jobId` for evidence storage, use a distinct authoring run ID on retry)
     and account for real spend. Add a unit test.

## Part B: Reporter (`src/crew/roles/reporter.ts`) and `--runs-dir`
- Implement `src/crew/roles/reporter.ts` (under 300 lines; split small helpers if needed). It reads recorded state
  only (mailbox deliveries, journal, budget, pauses, commit-bound Sonar gate records, ledger, `watch-state.json`)
  and never runs tests or calls GitHub/SonarQube.
- Write the existing Morning Report (`reports/morning-report.html` and `reports/morning-report.json`) via the
  existing Morning Report builders, plus a **Crew Activity** section showing:
  - Problems first (`needs_human`, `pr_blocked`, `fix_failed`, drift alarms).
  - Each job's path from role to role (handoffs and why), rejections with reasons, and service-limit pauses.
  - Each PR's latest state (reading the commit-bound SonarQube gate record from A4), with its recheck history
    below it.
  - Never round `not_run` or `never_analysed` up to a pass.
- Write reports atomically via temp file + `renameSync`.
- Wire `--runs-dir` for `shift --crew` (remove `'runs-dir'` from `legacyOnly` in `src/cli.ts`), exporting the
  readable timestamped run log, summary Markdown, and Morning Report HTML/JSON with `redactForExport`
  (`src/runs-export.ts`).
- Add unit tests for Reporter (problems-first ordering, recheck latest-state vs history, commit-bound Sonar gate,
  `--runs-dir` redaction) and a real process-tree kill test for Reporter.

## Rules
- No paid Tirion runs from code or tests, no pushes, no GitHub or SonarQube writes.
- Do not weaken checks. No finding- or PR-specific code. No sample data in `src/`. Crew files under 300 lines.
- Keep CI coverage >= 80% and 0 SonarCloud issues (no backtracking regexes, low complexity).
- Typecheck passes (`tsc --noEmit`). Commit after each item.
- Finish with what you built, test results, and open doubts. If you run out of room, stop at a clean commit and
  say what is left.
