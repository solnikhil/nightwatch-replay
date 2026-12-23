# Brief 18: the SonarQube gate was never asked, and evidence that belongs to the finding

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

## Part A: the SonarQube gate (do this first)
### What happened
The crew opened Umami fork PR 33. SonarQube passed it within a minute. The crew polled seven times, 10 ms each, and
then published "SonarQube: never_analysed" in the PR and the report. Each stored gate record says "missing controller
config: SONAR_HOST_URL": `cli.ts` passes `sonarHostUrl` only when `--sonar-host` is given, Scout has its own default,
and the Publisher has none. SonarQube was never asked. The missing setting was reported as a fact about the PR.

### Build
1. Resolve the SonarQube settings once, with one default, for Scout, Verifier, Publisher, `preflight` and `drift`.
2. A gate that could not be asked (missing setting, network error, bad response, no permission) is its own state,
   `not_checked`, with the reason. It is never `pending` or `never_analysed`, and it is retried. `never_analysed`
   needs a successful answer from SonarQube that shows no analysis for that PR.
3. `preflight` makes a real read of the PR gate endpoint through the same code path the Publisher uses, and fails if it
   cannot. `shift` refuses to publish to GitHub without working gate settings.
4. A regression test goes through the CLI argument path with no `--sonar-host`, and asserts which URL the Publisher
   asks. Look for other settings that reach only some roles in the same way, and fix them.
5. `recovery-proof` reported $1.7769 committed when the budget file says $0.8885: `recovery-proof.ts` counts crew
   reservations twice. Count each reservation once, by id. A crash retry is allowed to be a second reservation for the
   same attempt when the first belongs to a session cut off by the kill, both are inside the cap, and the killed one
   stays charged. Any other duplicate still fails.
6. PR titles name the project and the file, for example `[Nightwatch] fix(stdio): linear-time trim (typescript:S8786)`,
   not only SonarQube's rule text.

## Part B: evidence
### What happened
In rehearsal 2, `typescript:S7767` jobs for `MetricCard.tsx` and `Breakdown.tsx` each spent a paid session and then
failed. The frozen evidence imports the file directly and calls `parseTime`, a function from an unrelated finding in
`src/lib/format.ts`. A `.tsx` file cannot even be loaded that way (`ERR_UNKNOWN_FILE_EXTENSION`), so no fix could pass.
The previous shifts rejected the same jobs for the same reason and blamed the fix.

### Build
1. Remove the assumption that every S7767 finding is `parseTime`. Derive the check from the flagged function. Where it
   cannot run standalone, use a `static_recheck` located by text and enclosing function, never by line number.
2. Look for the same mistake in the evidence of every other supported rule, and fix what you find.
3. Before any paid session the evidence must be valid: on the base commit it fails for the defect itself, by assertion.
   An import, load or environment error means the evidence is broken. End that job as "evidence could not run,
   nothing spent" and report it as our fault, not as a failed fix.

Tests: a `.tsx` component, a non-exported function and a standalone function, each with neutral example code, plus a
broken-evidence job that spends nothing.

## Rules
- Do not edit `umami-reference`, the other worktrees, or any state directory. No paid runs, pushes or GitHub writes.
- Do not weaken checks. Files in `src/crew/` stay under 300 lines. Typecheck passes. Commit each item.
- Finish with what you built, test results and open doubts.
