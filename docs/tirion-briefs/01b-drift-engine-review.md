# Brief 1b: finish the drift engine and fix review findings

Your last session lost its model connection before it finished. `src/drift-lane.ts` and
`tests/drift-lane.test.ts` are written but uncommitted; the 12 drift tests pass. Brief 1 still applies.

Fix these review findings, each with a test:
1. `checkDrift` records `executed: false` for every `inconclusive` outcome, even when evidence or public
   tests ran. The record must say truthfully whether anything was executed.
2. `broken` and `obsolete` are decided from one run. Some frozen evidence is timing-based, so one noisy
   run could condemn a good PR. Repeat the deciding run before recording either outcome. If the repeat
   disagrees, record `inconclusive` with both results in the reason. This includes the public-test route
   to `broken`.
3. An `inconclusive` outcome is retried at every later upstream commit even if nothing relevant moved.
   Separate transient reasons (timeout, spawn error, git failure), which should be retried, from settled
   ones (target file gone, evidence line not locatable, missing module), which should carry forward until
   one of the PR's files or the dependency manifest/lockfile changes. Record which kind it was.

`npm run build` must run before the full suite: some existing tests load `dist/`.
The full suite takes over 10 minutes on this machine. Run targeted test files while you work, then
typecheck. The reviewer runs the full suite.
Commit in small, clear steps. Do not push. Finish with what changed, test results and open doubts.
