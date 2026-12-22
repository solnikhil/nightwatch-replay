# Brief 2: `drift` command over existing receipts

## How to run commands in this session (important)
Any shell command that runs longer than 30 seconds kills this session. So never run vitest directly, and
never use `then_run` with a test. Run tests only through this helper, one or more named files at a time:
- `node ../tirion-tools/job.mjs test tests/drift-lane.test.ts` starts the tests and waits up to 20 seconds.
- If it prints STILL RUNNING, call `node ../tirion-tools/job.mjs wait`, and repeat until FINISHED.
Pass `yield_time_ms: 30000` on those calls and on `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`.
`npx` is blocked. Do not run the full suite; the reviewer does.

## First
`src/drift-lane.ts`, `src/types.ts` and `tests/drift-lane.test.ts` hold your reviewed fixes from brief 1b.
One test in there is wrong: in "transient inconclusive is retried; settled inconclusive carries
forward...", `rows[2].executed` is expected to be false. The manifest moved, so the evidence really did run
before the line was found missing, and the engine truthfully records `true`. Correct that expectation (do
not change the engine to suit it), assert `rows[0].executed` is true for the same reason, run the file,
then commit before you start anything else.

## Build
A CLI command: `nightwatch-replay drift --repo <checkout> --state-dir <dir> --receipts <dir>[,<dir>...]
--upstream-url <url> --upstream-ref <branch> [--max-steps N] [--pr-prefix-repo owner/name]`

1. Load receipt-bearing PRs from the ledgers in one or more earlier state directories. Open those ledgers
   read-only: never migrate or write to them. A usable subject needs a receipt, its evidence bundle, base
   and head commits, and a published PR number. Use the receipt and bundle integrity checks that already
   exist; a subject that fails them is reported as skipped with the reason, never silently dropped. If the
   same PR appears in two ledgers, use the one whose head commit matches the PR's published head.
2. Prepare `<state-dir>/mirror.git` with the head commits (from the source state directories' mirrors
   where present, else a read-only fetch) and the upstream branch. Put network fetches behind an
   injectable function so tests never use the network.
3. Run `runDriftLane` in upstream order: finish every PR for one upstream step before the next step. A run
   cut short then leaves every PR checked up to about the same upstream commit. `--max-steps` limits steps.
4. Log one JSON line per outcome to `<state-dir>/drift.log`, and write `drift-report.json` and
   `drift-report.md`: current outcome per PR, the upstream commit where it changed, conflict files,
   reasons, counts of checks that ran versus carried forward, and skipped subjects. Say plainly that
   carried-forward steps ran nothing. A PR whose last real check was at its base must say so.
5. This command never pushes, comments, edits a PR or calls Tirion.

Also: `checkDrift` returns `carried_forward` for the first step when nothing changed, with
`carriedFromOutcome: null`. Make the report render that as "unchanged since the original receipt".

## Tests: `tests/drift-command.test.ts`
Real temp git repos and real SQLite ledgers. Cover: loading from two ledgers, source ledgers unchanged
byte for byte, a tampered receipt skipped with a reason, step order across PRs, resume, `--max-steps`,
and report wording for static rechecks and carried-forward steps.

## Rules
- Do not edit or delete existing tests or weaken checks. You may refactor `runDriftLane`'s loop order.
- No PR-number-specific or finding-specific code. No sample data in src/. No shell strings for git.
- Typecheck passes. Commit in small, clear steps. Do not push.
- Finish with what you built, test results and open doubts.
