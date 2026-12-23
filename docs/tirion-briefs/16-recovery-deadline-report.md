# Brief 16: recovery, deadline and reporting faults from the rehearsal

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

## What happened
The same rehearsal had two real process-tree kills. `recovery-proof` said FAIL, correctly. Judges run this test by hand:
stop the crew in the middle of a job, start it again, and it must carry on from where it stopped.

1. **The interrupted job is not resumed first.** Its delivery stays `claimed` by the dead process until the renewed
   claim lapses, and other work goes ahead of it. Holding the controller lease proves that every earlier claim is
   dead. So right after taking the lease, before any schedule or new work: release claims and journal step claims
   left by earlier controllers, without using up a delivery attempt, and run the interrupted job next. Log one line
   that a person can read: which job, which role, the last finished step, what is skipped and what runs again.
2. **`recovery-proof` must judge this fairly.** Wait for the interrupted work to finish, within a stated bound that
   fits a real job, and then check it. Do not loosen the invariant: a job that is still stuck is a FAIL. The old
   "no Omega run was mid-flight" case stays a pass, but the report says that this kill did not test recovery.
3. **The run overran its deadline by nine minutes** because a long step was not interrupted. Abort long steps at the
   deadline (Fixer sessions get the existing grace), stop their processes, hand the job back, and still write the
   report. Add a hard stop for steps that ignore the abort signal.
4. **The report said "Problems: None recorded"** with eight unfinished jobs, one of them cut off by a kill, and a
   deadline overrun. List as problems: unfinished jobs with their last step, unsettled spend, an overrun, and no fix
   completed. The summary must also show the time totals and what the Watcher did.
5. **Money spent on a bug that is not there.** Fixer paid for a session, then Verifier found `not_reproduced_on_base`
   and sent it back for a second paid attempt. Check that the frozen evidence fails on the base commit before any
   paid session. If it does not, end the job as "not reproduced on the current code, nothing spent". That verdict
   never goes back to Fixer.
6. `recovery-proof run` must exit nonzero when its verdict is FAIL.

## Tests
Real process-tree kills during Fixer and Verifier in which the interrupted job is the first work after restart, with
the paid session counted once. A slow step that ignores the abort signal. The report cases in item 4. No session
starts when the base check does not fail.

## Rules
- Do not edit `umami-reference`, the other worktrees, or any state directory. No paid runs, pushes or GitHub writes.
- Do not weaken checks. Files in `src/crew/` stay under 300 lines. Typecheck passes. Commit each item.
- Finish with what you built, test results and open doubts.
