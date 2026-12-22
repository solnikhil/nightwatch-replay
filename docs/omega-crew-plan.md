# Omega crew: plan for replacing the Nightwatch core

Status: approved with changes (brief 6). Steps 1 and 2 are built (`src/crew/`: messages, honest, runlog, mailbox, journal, budget, lease, controller); roles start in step 3. The VERIFY items below are resolved in section 0a. Where the text below still says the mailbox is one rewritten file, or that the run lease uses `claimWaitingWorkflowRun`, section 0a overrides it. Author: Tirion. Basis: `@future-agi/omega-core` 1.9.0 as installed in
`node_modules` (export names checked against `dist/*.d.ts`), the three old core files, and the modules they call.
I did not run any tests or build while writing this. Omega cookbook examples (39/40/41/43/45/46) live in
`.nightwatch-job/omega-src/examples/cookbook`; I confirmed the folder exists but have not read them end to end.
Step 1 must do that and write down any signature I guessed wrong (marked **VERIFY** below).

## 0a. What is true (checked against the installed package, brief 6)
Every VERIFY item below was checked against `node_modules/@future-agi/omega-core` (declarations plus throwaway scripts) and cookbook 39, 41, 43, 45, 46 were read. Results:

1. **Mailbox is not one rewritten JSON file.** `FileAgentMailboxStore` is a base file plus an append-only WAL (`<file>.wal.jsonl`), with snapshots written to a temp file then `rename`d, a `<file>.lock` for writers, and torn-tail detection (`agent-mailbox-wal.js`). Kill test (`tools/verify/mailbox-kill.mjs`, child process appending 2 KB deliveries, `TerminateProcess` mid-run, three rounds, reopened each time): every delivery the child had recorded as written was still present (139 of 139 recorded, 0 lost), and the stale lock was moved aside (`.lock.<id>.dead`). A delivery written but not yet recorded may also survive. So no Sqlite replacement is needed; the file store is kept. The real kill of a controller that is writing to the mailbox, journal and budget is `tests/crew-kill-controller.test.ts` (passes). Two more facts from building it: every mailbox write, claim and ack needs an authenticated `caller` option naming the role, and the session policy's `allowedPeerEdges` is enforced (a send on an edge not in `CREW_EDGES` is refused).
2. **Orchestration scheduler cannot drive our roles.** `createAgentOrchestrationScheduler.runCycle()` dispatches work items to the mailbox, then itself claims and acknowledges them and writes a decision record. It runs no caller function. Our controller loop claims and runs roles; the scheduler is not used. Plan and receipt builders may still feed the Reporter.
3. **Durable task journal fits as the step journal.** `runOmegaDurableTaskEpoch` runs `OmegaDurableTaskStepDefinition`s in order; `activity` and `memory_write` steps replay once succeeded, `compute` steps always re-run. The handler gets `{taskId, epochId, stepId, idempotencyKey, priorResults, at}` and returns `{result: JsonValue}`. A step left `started` after a kill replays as failed ("interrupted"), never as success; `claimOmegaDurableTaskStep` gives per-step claims with a lease (default 10 minutes). `journal.ts` uses `FileOmegaDurableTaskJournalStore` with one epoch per job and `activity` steps for side effects.
4. **Run lease: `claimWaitingWorkflowRun` does not fit.** It operates on a `WorkflowRunStore` record whose status is `waiting` and refuses anything else (`not_waiting`, `checkpoint_changed`). A controller is not a waiting workflow. `controller.ts` implements its own lease file (exclusive create, heartbeat rewrite via temp file and rename, expiry check, owner id) and keeps the OS lock as before.
5. **`makeVerifiedHandoff` / `buildReconciliationPrompt` are model-prompt helpers** (a re-runnable check plus a refutation, rendered into a prompt). Our Verifier is code, not a model. The Fixer retry prompt may use `buildReconciliationPrompt` for the rejection reason; the Verifier does not.
6. **Cookbook 41 (schedule):** the CLI `durable-task due-run` queues at most once per epoch and the caller must persist `lastRunAt` itself. Watcher uses `planOmegaDurableTaskSchedule` and `omegaDurableTaskScheduleRunKey` the same way and stores `lastRunAt` in our state. **Cookbook 43 (work queue):** `createWorkQueue` has leases, retries, dead-letter and a SQLite event store; kept as the fallback if the mailbox is ever not enough. **45/46:** model-agent handoff and team patterns; they confirm roles are model agents there, which is why ours are plain functions.
7. **`sonar-gate.ts` cannot tell pending from never analysed.** Every case without a gate status returns `status: 'unavailable'`, and `shouldRetryAttempt` retries on all of them. Today's facts: PRs 18 to 31 are listed with no `status`, `commit` or `analysisDate`, and the GitHub `sonarqubecloud` check stays `queued` for hours. `src/crew/honest.ts` adds `classifySonarWait` which, once the bounded wait has ended, returns `never_analysed` for an `unavailable` result with no analysis date, no analysed commit and no gate status; `pending` only while the wait is still open.
8. **Spend, two edits to the plan:** a session with no recorded result stays charged at its full reservation; a crash retry needs a new reservation inside the same nightly cap (section 5 below).

## 0. Problem with the old core
- `src/shift-runner.ts` (2181 lines), `src/pipeline.ts` (1223) and `src/omega-checkpoints.ts` (449) use Omega only as
  a stage-name checkpoint store (`SqliteDurableRunStore`, `SqliteOmegaProofReceiptStore`). One loop does scouting,
  fixing, verifying and publishing. There are no roles, no handoff messages, no leases.
- `runVitestFiles` (`src/verifier.ts:176-183`) returns `passed: true` with output "No test files specified."
  when nothing ran. Callers (`verifier.ts:373`, `:382`, `drift-lane.ts:435`) treat that as a pass.
- Omega is a dependency, but the crew idea (roles, mailbox, orchestration plan, resumable tasks) is unused.

## 1. Omega APIs that carry the design
All names below are exported from the package root (`dist/index.d.ts` re-exports the listed modules).

| Need | Omega mechanism | File in `dist/` | Notes |
|---|---|---|---|
| Roles and handoffs | `FileAgentMailboxStore`, `createAgentMailboxSession`, `createAgentMailboxDelivery`, `claimAgentMailboxDelivery`, `acknowledgeAgentMailboxDelivery`, `isClaimableAgentMailboxDelivery`, `supersededAgentMailboxDeliveryIds` | `agent-mailbox.d.ts` | One mailbox session per run. Each handoff is a delivery addressed to a role. Claim = lease; ack = done. File store is a single JSON file: fine for one controller, not for many writers (see 5). |
| Plan and trace of who did what | `createAgentOrchestrationPlan`, `createAgentOrchestrationTrace`, `createAgentOrchestrationReceipt`, `createAgentOrchestrationScheduler` | `agent-orchestration*.d.ts` | Plan = the 7 roles and allowed edges. Receipt feeds the Reporter. **VERIFY** whether the scheduler can drive our own role functions or only Omega agents. |
| Resumable steps | `runOmegaDurableTaskEpoch`, `replayOmegaDurableTaskEpoch`, `planOmegaDurableTaskRecovery`, `applyOmegaDurableTaskRecoveryPlan`, `FileOmegaDurableTaskJournalStore` | `durable-task.d.ts`, `durable-task-journal-store.d.ts` | Journal of steps with replay: a step with a recorded result is returned, not rerun. This is the main "no repeated work" tool. **VERIFY** the step result and idempotency-key shape. |
| Schedule / recurring drift pass | `planOmegaDurableTaskSchedule`, `omegaDurableTaskScheduleDueState`, `runDueOmegaDurableTaskSchedules`, `omegaDurableTaskScheduleRunKey` | `durable-task.d.ts` | Drives the Watcher: due-state plus a run key stops the same tick running twice. |
| Run record, one controller | `SqliteDurableRunStore.createIfAbsent`, plus `claimWaitingWorkflowRun`, `renewWorkflowRunClaim`, `releaseWorkflowRunClaim`, `workflowRunClaimIsExpired` | `workflow-run-claim.d.ts` | Lease with expiry replaces the home-made `acquireControllerLock` (`pipeline.ts:269`). Heartbeat = `renewWorkflowRunClaim`. **VERIFY** it works on a `DurableRunRecord`, not only workflow runs. |
| Proof of evidence | `SqliteOmegaProofReceiptStore`, `createOmegaEvidenceProofReceipt`, `validateOmegaProofReceipt` | already used in `omega-checkpoints.ts` | Keep. Receipts are commit-bound. |
| Verifier independence | `makeVerifiedHandoff`, `buildReconciliationPrompt` | `verified-handoff.d.ts` | **VERIFY** what it checks; use it only if it fits "Verifier rejects with a reason". |

Where Omega does not fit:
- Omega's agents are model agents. Our Fixer runs an external process (`tirion --prompt`), and the Verifier runs
  vitest and git. So roles are plain async functions registered under Omega roles; Omega gives the mailbox,
  journal and leases, not the work. This is deliberate, not a gap.
- `FileAgentMailboxStore` rewrites one file. At the expected volume (hundreds of messages a night) this is fine.
  If it proves slow or corrupt after a kill, fall back to the Sqlite durable run store for message rows. Test it
  in step 1 with a real kill during a write (section 8).
- No Omega API gives a SonarQube gate, spend cap or PR logic. Those stay as our tools.
- Process-tree kill and Windows job objects stay in `src/win-process-tree.ts`.

## 2. Roles
Message = mailbox delivery whose body is a JSON object with `kind`, `jobId`, `attempt`, `commit?`, and the fields
below. `jobId` is derived from the finding (reuse `deriveDeterministicTaskId`, `shift-runner.ts:183`).

| Role | Input | Output | May | Must never |
|---|---|---|---|---|
| Scout | tick (run start, or Watcher "need work") | `FixJob {jobId, finding, repoBase, budgetUsd}` | Read SonarQube issues (`sonar-scout.ts`), skip jobs already in the ledger or with an open PR, rank. | Edit code, spend on Tirion, open PRs. |
| Fixer | `FixJob` or `RetryJob {reason}` | `Candidate {jobId, commit, worktree, spendUsd}` or `FixFailed {reason}` | Create a worktree, run `tirion --prompt` under the per-job cap, commit inside scope (`validateRepairScope`). | Run the final verification, push, open a PR, exceed scope or cap, retry more than once. |
| Verifier | `Candidate` | `Verified {commit, evidence}` or `Rejected {reason}` | Rerun evidence in a clean checkout of the commit (`runIndependentEvidenceCheck`, differential replay), run public tests, write receipt. Return one of `pass / fail / not_run`. | Read the Fixer's claims as proof, edit files, run Tirion. |
| Publisher | `Verified` | `PrReady {pr, commit}` or `PrBlocked {pr, commit, reason}` | Push branch, create or reuse draft PR (`github-publisher.ts`), wait for the Sonar gate on that exact commit, with a bounded wait. | Mark ready without a passing gate on the PR head commit; wait unbounded. |
| Watcher | schedule tick | `Rebase/Recheck {pr}` -> Verifier, or `FlakyRerun {pr}` | Check upstream movement (`drift-lane.ts`), rerun flaky suites, re-request the gate. | Change code itself; restart finished jobs. |
| Reporter | run end, or `--report` | Morning Report files | Read the ledger, journal, mailbox and receipts only. | Run tests, call SonarQube or GitHub for new facts, round any state up. |

Rejection path: `Rejected` -> Fixer once (`attempt: 2`, with the reason in the prompt) -> second `Rejected` becomes
`NeedsHuman {jobId, reason}`, which the Reporter lists. Never a third attempt.

## 3. What survives `kill -9`
State lives in three durable places under `<stateDir>`: the mailbox file, the durable-task journal, and the
existing ledger (`ledger-store.ts`). Rule: **a side effect is recorded as "intent" before it runs, and as "result"
right after.** On restart the controller replays the journal; any step with a result is skipped.

| Killed during | On disk | Restart does | Not repeated |
|---|---|---|---|
| Scout | no delivery yet or an unacked tick | reruns Scout (read only, free) | n/a |
| Fixer, before commit | job claimed, worktree maybe dirty, intent row with spend reserved | claim expires; worktree reset to base; one retry of the same attempt, **counted** against the budget | the reserved spend stays counted, so the cap can't be bypassed by dying |
| Fixer, after commit, before handoff | commit in the local mirror, result row written | finds commit by `jobId` (`commitExistsInMirror`) and sends `Candidate` | the paid Tirion session |
| Verifier | claimed `Candidate`, no result | claim expires, reruns (free, deterministic, no paid session) | Fixer session |
| Verifier after receipt | proof receipt + result | sends `Verified` | verification |
| Publisher before push | intent row | pushes (idempotent per commit) | nothing yet |
| Publisher after push, before PR | branch exists on remote | looks up PR by head branch via GitHub; creates it only if none | PR |
| Publisher waiting on gate | PR number, commit, wait start time | resumes the wait using the *original* start time | PR, push |
| Reporter | partial report file | rewrites report to a temp file then renames | n/a |

Honest risks:
- GitHub PR create is not atomic with our record. The only protection is "look up by head branch first". A kill
  between the API call and the ledger write is covered by that lookup; I consider it sufficient but it needs a
  test with a fake GitHub that records create calls.
- Tirion's spend after a kill mid-session can't be read back. We charge the full job cap for any session with no
  recorded result. That overcounts, never undercounts.
- Mailbox claims depend on clock time; a long clock jump can expire a live claim. One controller makes this
  harmless because it's the only claimer.

## 4. File layout (`src/crew/`)
Target: every file under 300 lines.

```
src/crew/
  messages.ts        message types + validators (FixJob, Candidate, Verified, ...), tri-state TestOutcome
  mailbox.ts         wrapper over FileAgentMailboxStore: send, claimNext(role), ack, snapshot
  journal.ts         wrapper over durable-task journal: intent/result steps, replay
  controller.ts      lease, heartbeat, tick loop, stop file, deadline; the only place that starts roles
  budget.ts          spend reservation/charge, per-job and per-night cap (uses spend-pacing.ts)
  runlog.ts          timestamped line log to runs/<runId>.log + machine JSONL
  roles/scout.ts  roles/fixer.ts  roles/verifier.ts  roles/publisher.ts  roles/watcher.ts  roles/reporter.ts
  honest.ts          "not_run" and "never_analysed" helpers shared by Verifier, Publisher, Reporter
  index.ts           runCrew(config)
```

Existing modules:
- **Stay as tools** (called by roles, small edits only): `tirion-runner.ts`, `worktree-manager.ts`, `isolation.ts`,
  `win-process-tree.ts`, `executable-resolver.ts`, `sonar-scout.ts`, `sonar-gate.ts`, `github-publisher.ts`,
  `evidence-freezer.ts`, `ledger-store.ts`, `rate-limit.ts`, `spend-pacing.ts`, `receipt.ts`, `drift-lane.ts`,
  `drift-text.ts`, `drift-report.ts`, `morning-report*.ts`, `report-*.ts`, `runs-export.ts`, `types.ts`.
- **Rewritten:** `verifier.ts` (`runVitestFiles` returns a tri-state; `runIndependentEvidenceCheck` and
  differential replay stay but are split, since the file is 639 lines), `omega-checkpoints.ts` (shrinks to the
  proof-receipt wrapper, the stage list goes away), `watch-shift.ts` (becomes the Watcher + controller loop),
  the Sonar wait loop inside `sonar-gate.ts`.
- **Deleted at the end (step 5):** `pipeline.ts`, `shift-runner.ts`, and the stage-order code in
  `omega-checkpoints.ts`. Only after the CLI no longer imports them.
- **Over 600 lines, with a reason:** `morning-report.ts` (1998), `morning-report-html.ts` (1371),
  `ledger-store.ts` (1583), `lane-a-additive-test.ts`, `input-minimizer.ts` are out of scope here and are not
  touched; they are tools with their own tests. No new `src/crew/` file may exceed 600; target 300.
  `drift-lane.ts` (849) and `evidence-freezer.ts` (927) are unchanged except for the tri-state fix.

## 5. Spend, pacing, deadline, stop file, controller
- **Per-job cap:** from config, passed to `tirion --prompt`. `budget.ts` writes a reservation row before the process
  starts and settles it after. Rejected retries get a smaller cap (half of the original, config-tunable).
- **Per-night cap:** sum of settled + reserved. At 100% Fixer returns nothing and the crew switches to Watcher and
  Publisher only. Pacing uses existing `evaluateSpendPacing` so spend spreads over the window, not the first hour.
- **Deadline:** `--until` or `--hours` (default 8, the 6-hour minimum is the target, not a limit). At deadline minus
  a grace period no new Fixer jobs start; in-flight roles finish; Reporter always runs.
- **Stop file:** `<stateDir>/STOP`. Checked between messages and every 5 s inside long waits. On stop the current
  process tree is killed with `win-process-tree`, claims are released, and Reporter runs.
- **One controller:** lease on the durable run record via `claimWaitingWorkflowRun`/`renewWorkflowRunClaim`
  (**VERIFY** fit). Heartbeat every 30 s; lease 3 minutes. Second controller exits with a clear message and
  nonzero code. The existing OS lock stays as a belt-and-braces check until the Omega lease is proven under kill.
- **Run log:** `runs/<runId>.log`, one line per event, ISO timestamp with timezone, role, jobId, event, short
  detail, plus a heartbeat line every 5 minutes so a six-hour log shows liveness. JSONL beside it for the Reporter.
  `runs/` is git-ignored as today; the Reporter copies what it needs.

## 6. Honest records
**Tri-state everywhere.** `TestOutcome = 'pass' | 'fail' | 'not_run'`, with `reason` on `not_run`. Never a boolean.
- `runVitestFiles`: empty or missing `testFiles` returns `not_run` ("no public test files selected"), exit code
  not 0. A run where vitest reports zero tests also returns `not_run`. A spawn error or timeout is `fail`.
- Verifier combines outcomes: any `fail` rejects. `not_run` for public tests does **not** reject, but the receipt
  says "public tests: not run", and the PR body (`buildPrBodyMarkdown`) and Reporter print it as such.
  Whether a PR with `not_run` public tests may leave draft is a config choice, **default: no**.
- `types.ts` and ledger rows get a migration: old rows with the "No test files specified." string are read as
  `not_run`. The ten public PRs already open should be edited once with a corrected note (a separate manual step,
  listed in the Reporter output, not done by this plan).
- Tests must fail if any code path maps `not_run` to "pass", including report text.

**Sonar never analyses a PR.** Publisher polls `evaluateSonarPrCandidateGate` for the PR head commit with a
bounded schedule (config; default 3 polls over 15 min, then one recheck after later jobs). Outcomes:
`passed`, `failed`, `pending`, `never_analysed` (no analysis for that commit/PR after the limit). On
`never_analysed`: PR stays draft, a `PrBlocked {reason: 'sonar_never_analysed'}` is recorded once, the Publisher moves
to the next job, and the Watcher rechecks on later ticks at a long interval without blocking anything. The Reporter
lists these PRs under "blocked: SonarQube did not analyse this commit". Nothing waits longer than the poll limit.
**Risk:** I have not yet read how `sonar-gate.ts` tells "pending" from "never analysed". Step 1 reads it, and may
need to add a CI-side check (e.g. whether the Sonar workflow ran at all).

## 7. CLI compatibility
`src/cli.ts` stays the entry point; handlers at `cli.ts:333` (preflight), `:379` (recovery-proof), `:642` (shift),
`:741` (drift) keep their flags and exit codes.
- `shift` -> `runCrew(config)`. Existing flags map to config; `ShiftConfig`/`ShiftRunResult` fields the CLI and
  report read are kept as a thin adapter in `src/crew/index.ts`, so `cli.ts` changes by a few lines.
- `drift` -> `drift-command.ts` unchanged, calling the Watcher functions (which call `checkDrift`/`runDriftLane`).
- `preflight` -> unchanged checks, plus new ones: mailbox and journal files open, Omega lease can be claimed,
  `tirion` executable resolves, STOP file absent.
- `recovery-proof run` (`recovery-proof.ts`, 1051 lines) kills the old controller at stage boundaries. It must be
  retargeted to kill during each role (section 8). Its report format stays so existing readers still work.
Risk: the CLI and report types may depend on `PipelineStage` names. Step 3 greps for all uses before deleting.

## 8. Tests
**Unchanged (should still pass):** `executable-resolver`, `drift-command`, `drift-lane`, `drift-verdicts`,
`morning-report`, `report-boundary`, `controller-boundary` (update the path list if it checks file names),
`evidence-integrity`, `ci-coverage` (check the coverage config includes `src/crew`).
**Rewrite (they test old internals):** `kill-resume.test.ts` (stage-based), `scheduler.test.ts` and
`watch-shift.test.ts` (old loop), the pipeline/shift parts of `nightwatch.test.ts`, `milestone2-unit.test.ts`,
`work-lanes.test.ts` and `demo-readiness.test.ts`. Step 4 reads each and splits "tests a tool" (keep) from "tests
the old loop" (rewrite). I have not opened these files; the split is a judgement from names and sizes.
**New:**
- `messages`: validators reject bad shapes; `TestOutcome` has no boolean coercion.
- `honest`: empty test list -> `not_run`; zero tests collected -> `not_run`; `not_run` never prints "pass".
- `mailbox` and `journal`: claim expiry, double-claim refused, replay skips finished steps.
- Role unit tests with fakes for Tirion, GitHub and SonarQube (call counters).
- Sonar: never analysed -> blocked once, no wait beyond the poll limit (fake clock).
- Budget: reservation survives restart; a killed paid session is charged in full.
- **Real process-tree kill per role** (`tests/crew-kill-*.test.ts`): launch the controller as a child process with
  fake `tirion`/`gh`/Sonar scripts, hold each role at a barrier file, `kill -9` the whole tree (`taskkill /T /F`
  on Windows), restart, and assert from call counters: Tirion invoked once per job, `gh pr create` once per commit,
  no step run twice, Reporter output complete. One test each for Scout, Fixer (before and after commit), Verifier,
  Publisher (before push, after push, during the gate wait), Watcher, Reporter. Also a second-controller test.
- Long-run soak: 6-hour run with fakes and a fast clock is not a substitute for a real overnight run; the real one
  is a manual acceptance step, logged under `runs/`.

## 9. Build steps (each ends with `npm run build` and `npm test` green)
1. **Foundations and the honesty fix.** Read cookbook 39-46 and `sonar-gate.ts`; confirm every **VERIFY** item with a
   small script; write the findings at the top of this file. Add `crew/messages.ts`, `honest.ts`, `runlog.ts`.
   Fix `runVitestFiles` to the tri-state and update its callers and report text. Add the honest tests. Old core still runs.
2. **Durable plumbing.** `mailbox.ts`, `journal.ts`, `budget.ts`, `controller.ts` (lease, heartbeat, STOP, deadline)
   with unit tests and a real kill test of the controller plus mailbox write. No roles yet.
3. **Roles, first pass.** Scout, Fixer, Verifier, Publisher (incl. never-analysed handling) with fake-tool tests, then
   per-role kill tests. `shift` runs the crew behind a flag (`--crew`); the old path is still default.
4. **Watcher, Reporter, CLI switch.** Add the Watcher on the schedule API and the Reporter from recorded state; make
   crew the default for `shift`/`drift`/`preflight`; retarget `recovery-proof run`; rewrite the old-internals tests.
5. **Delete and prove.** Remove `pipeline.ts`, `shift-runner.ts`, the stage code, dead tests and exports. Run a
   real unattended run of 6+ hours with the real tools, keep the log in `runs/`, and record the result honestly,
   including any stop or failure.

## 10. Biggest risks
- Omega's scheduler or lease APIs may not fit our external-process roles; the fallback is the journal plus our own
  controller loop, with Omega still holding mailbox, journal, receipts. I would accept that rather than force a fit.
- Windows process-tree kill in tests is slow and can be flaky; keep these tests few, each with a hard timeout.
- A real six-hour run depends on SonarQube and GitHub rate limits and on spend caps; we only know it works after
  step 5 and must not claim it earlier.
