# Windows baseline probes

Run from this project with Node 24. The baseline must be a trusted, clean checkout.
These tools do not sandbox arbitrary candidate code. Keep output outside both repositories.

1. Use pnpm 12.3.4 in the Umami checkout. Run `pnpm install --frozen-lockfile`,
   `pnpm build:packages` and `pnpm generate:db:client` with SKIP_DB_CHECK=1 and a
   dummy localhost DATABASE_URL. No database service or Docker is required for these unit tests.
2. Run `node tools/verify-umami.mjs ../umami-reference ../baseline-evidence`.
   Each invocation creates a new directory with full Vitest JSON for each zone
   and a summary. A failure in any zone returns a nonzero exit after all three.
   A setup error, offset mismatch or changed tracked baseline aborts the probe.
3. Run `node tools/check-omega-durability.mjs` after `npm ci`. The child exits
   forcibly after persisting a checkpoint. The parent verifies the record survives
   in a fresh connection. The run still says running, so recovery must explicitly
   reconcile ownership. This probe does not verify PR deduplication or Tirion cleanup.

## Observations at Umami 71b7be542490e6b7b342e4cf6873af592fbc1833

Node 24.14.1, Vitest 5.1.0. All three runs executed 196 files, 1,559 tests each.

| Zone | January / July getTimezoneOffset | Passed | Failing file |
| --- | --- | ---: | --- |
| UTC | 0 / 0 | 1558 | src/tracker/index.test.ts |
| Asia/Kolkata | -330 / -330 | 1558 | src/lib/date.test.ts |
| America/New_York | 300 / 240 | 1558 | src/tracker/index.test.ts |

Three separate UTC tracker runs produced fail, pass, fail with different failed
assertions. Treat this as suspected instability. The Kolkata failure concerned
getPeriodDateRange resolving today in a supplied timezone. Do not count either
observation as evidence of an offset repair.

With matching @vitest/coverage-v8 5.1.0 available, run in the trusted Umami checkout
under UTC using a fresh output directory:

```
node node_modules/vitest/vitest.mjs run src/lib/date.test.ts --coverage --coverage.include=src/lib/date.ts --coverage.reporter=json --coverage.reportsDirectory=../measured-date
```

All 91 date tests passed. The statement at src/lib/date.ts line 296 executed
eight times. This does not prove the missing-num branch was exercised.
