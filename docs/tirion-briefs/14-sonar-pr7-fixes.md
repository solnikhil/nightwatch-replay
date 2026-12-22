# Brief 14: fix the 2 SonarCloud issues on PR #7

GitHub Actions CI passed all 35 test files on Ubuntu with **90.4% new-code coverage**, **0.0% duplication**,
**A Reliability**, **A Maintainability**, and **100% hotspots reviewed**. SonarCloud reported exactly **2 open
issues** on PR #7; fix both cleanly:

1. **`src/scoped-tirion.ts:43` (`typescript:S8786`):**
   `out.matchAll(/^\s*(\d+)\s+(\d+)/gm)` has super-linear backtracking. Replace with linear line-by-line parsing
   (`out.split(/\r?\n/)`, `trim()`, split on whitespace, validate both tokens are non-negative integer strings/numbers
   with no backtracking regex).
2. **`tools/verify/mailbox-kill.mjs:31` (`jssecurity:S8707` — Path Traversal via CLI arguments):**
   `process.argv` paths are passed directly into `new FileAgentMailboxStore(file)` and `appendFileSync(ackFile, ...)`.
   Instead of passing arbitrary file paths on `process.argv`, pass only the temp directory basename (`basename(dir)`
   matching `/^mbox-[A-Za-z0-9_-]+$/`), derive `safeDir = resolve(tmpdir(), dirName)`, assert `safeDir` stays inside
   `resolve(tmpdir()) + sep`, and derive `file = join(safeDir, 'mailbox.json')` and `ackFile = join(safeDir, 'acks.txt')`
   from `safeDir`.

## Commands (important)
Any shell command over 30 seconds kills this session. Never run vitest directly; `npx` is blocked.
- Run `node ../tirion-tools/job.mjs test tests/scoped-tirion.test.ts` (and `wait` if needed).
- Run `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit` (`yield_time_ms: 30000`).
- Commit cleanly when passing. Do not push.
