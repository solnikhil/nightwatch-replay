# Brief 21: fix Windows `taskkill /T /F` exit-128 false `already-exited` when a child exits mid-kill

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

## What happened in Shift v2 (`crew-20261223024405386`)
- At 09:18:41 IST (64.5 min into the 6.5h shift, after opening 7 PRs #43–#49 all passing SonarQube and
  7/7 `omega_durable_runs` cleanly `succeeded`), Kill Cycle #1 fired.
- `pre-kill-1-snapshot.json` proved controller PID `18676` was alive with short-lived `git.exe` child
  processes (`22340`, `20716`).
- `terminateProcessTreeWindows` ran `taskkill /PID 18676 /T /F`. Windows `taskkill /T` killed PID `18676`
  (`SUCCESS: The process with PID 18676 ... has been terminated`), while a fast `git.exe` child exited
  naturally during the tree walk, causing `taskkill` to return exit code `128` (`not found` for that child).
- `src/win-process-tree.ts:193` blindly treated any `exitCode === 128` or `"not found"` as
  `method: 'already-exited'`.
- `src/recovery-proof.ts:986` saw `kill.method === 'already-exited'` and broke out of the kill loop,
  aborting the shift with `0/2 planned kills executed — FAIL` even though `taskkill` actually killed
  the live controller!

## Build
1. In `src/win-process-tree.ts` (`terminateProcessTreeWindows`), extract a small pure helper (easy to unit
   test cross-platform on Linux CI as well as Windows) to classify a `taskkill /PID <pid> /T /F` result:
   - If `error` is null -> `method: 'taskkill'`, `terminated: true`.
   - If `error` is non-null AND `stdout` shows `pid` itself was terminated (e.g., `SUCCESS:` line mentioning
     `PID <pid>`) -> `method: 'taskkill'`, `terminated: true` (a child exiting mid-tree-walk does NOT mean
     the target PID had already exited!).
   - If `error` is non-null (`exitCode === 128` or `"not found"`), and `pid` is NOT mentioned as terminated
     in `stdout`:
     - Only return `method: 'already-exited'` if `!isProcessAlive(pid)`.
     - If `isProcessAlive(pid)` is STILL `true` (e.g., `taskkill /T` aborted on a vanished child before
       killing `pid`), do NOT return `already-exited` — fall through to `process.kill(pid, 'SIGKILL')` (or
       retry `taskkill /PID <pid> /F` without `/T`).
2. Add unit tests in `tests/` (running cleanly on both Windows and Linux CI) covering:
   - `taskkill` exit 128 with `stdout` containing `SUCCESS: The process with PID 18676 ... has been terminated.`
     and `stderr` containing `ERROR: The process with PID 22340 ... not found.` -> returns `method: 'taskkill'`,
     `terminated: true`.
   - `taskkill` exit 128 with empty `stdout`, `stderr` `"not found"`, and `!isProcessAlive(pid)` -> returns
     `method: 'already-exited'`, `terminated: true`.
   - `taskkill` exit 128 when `isProcessAlive(pid)` is still `true` -> does NOT return `already-exited`.

## Rules
- Do not edit `umami-reference`, the other worktrees, or any state directory. No paid runs, pushes or GitHub writes.
- Do not weaken checks. Keep SonarCloud clean (0 new issues, no regex backtracking, >=80% new-code coverage).
- Typecheck, build, and targeted tests pass. Commit cleanly.
- Finish with what you fixed, test results, and any open doubts.
