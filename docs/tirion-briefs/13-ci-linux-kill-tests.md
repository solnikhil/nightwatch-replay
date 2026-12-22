# Brief 13: fix 3 Linux CI process-tree kill test issues

Ubuntu CI on PR #7 passed 32/35 test files (273/277 tests, including the Linux-only stub Tirion test) and hit
three small cross-platform test issues in the kill tests (zero failures in `src/`):

1. **`tests/crew-watch.test.ts:94`:** Calls `execFileSync('taskkill', ...)` unconditionally (`spawnSync taskkill ENOENT` on Linux).
   - Spawn `first` with `detached: process.platform !== 'win32'`, kill it via `await terminateProcessTree(first.pid!, { graceMs: 100 })`, and await `first` exiting.
2. **`tests/crew-kill-reporter.test.ts:11,38`:** Spawns `child` without `detached: process.platform !== 'win32'`, so on Linux `terminateProcessTree` cannot signal `-child.pid` (process group) and leaves the spawned `descendant` process alive (`expect(isProcessAlive(pid)).toBe(false)` fails).
   - Add `detached: process.platform !== 'win32'` to `spawn(...)` in `start()`, and poll briefly (up to ~1s) for `isProcessAlive(pid)` to become `false` after `terminateProcessTree` so Linux has time to reap the descendant.
3. **`tests/crew-kill-controller.test.ts:15,45`:** Spawns `tsx/dist/cli.mjs` (which forks a nested Node child on Linux) and calls `run.child.kill('SIGKILL')`, killing only the wrapper so the inner controller keeps holding `controller.lease` and causes `resume` to exit with code 1 (`LeaseHeldError`).
   - Spawn with `['--import', 'tsx', CHILD, ...]` (direct Node process, no wrapper) and `detached: process.platform !== 'win32'`, and capture stderr on `resume` for clear failure messages. Keep the `SIGKILL` hard kill assertion (`expect(killed.signal).toBe('SIGKILL')`).

## Commands (important)
Any shell command over 30 seconds kills this session. Never run vitest directly; `npx` is blocked.
- Use `node ../tirion-tools/job.mjs test <file>` / `wait` for each of the 3 edited test files, one helper call per command.
- Run `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit` (`yield_time_ms: 30000`).
- Commit cleanly when all 3 pass. Do not push.
