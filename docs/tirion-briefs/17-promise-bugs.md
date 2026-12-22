# Brief 17: let the crew fix real promise bugs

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

## Why
Umami has 24 open `typescript:S9383` issues (type BUG): promises that are neither awaited nor have their rejection
handled. Scout skips them as `unsupported_rule`, while its backlog of small style fixes is nearly empty. Three other
bug rules are skipped for the same reason: `typescript:S7727`, `typescript:S3923` and `typescript:S6638`.

## Build
1. Support these rules in `src/sonar-scout.ts` (`typescript:` files only), ranked above style rules. Keep the
   existing exclusions for security issues, sensitive files, tests and generated code.
2. The check uses the TypeScript compiler API on the flagged statement, located by its text and enclosing function,
   not by line number. For S9383, on the base commit the flagged expression must be a promise that nobody handles; on
   the fix it must be awaited, returned, or have a rejection handler. `void`, an empty `.catch(() => {})`, a comment, a
   disabled rule and deleting the call are all rejections. Use the type checker where the project's types load, and
   say so when they do not.
3. Label the evidence `static_recheck` with that method. It is not a behavioral replay. If a test can really trigger the
   rejection, the existing additive-test lane may produce one, under its existing rules.
4. The Fixer prompt gives the rule, the flagged code and its surroundings, and asks for the handling this codebase
   already uses for similar calls. It must not change what callers see unless the bug requires it, and it must say
   what now happens when the promise rejects. Put that sentence in the PR body.
5. Awaiting a call can change timing. When the enclosing function is a request handler or a React component or hook,
   the PR body says a person should check this, and why.
6. Verifier also compares TypeScript errors in the changed files on base and fix. New errors are a rejection. If the
   compiler cannot run, that is `not_run` with a reason.

## Tests
Neutral example code for each accepted and rejected form, moved lines, a promise that is already handled on the base
(no money spent), and one end-to-end job with fakes for Tirion, GitHub and SonarQube.

## Rules
- Do not edit `umami-reference`, the other worktrees, or any state directory. No paid runs, pushes or GitHub writes.
- Do not weaken checks. Files in `src/crew/` stay under 300 lines. Typecheck passes. Commit each item.
- Finish with what you built, test results and open doubts.
