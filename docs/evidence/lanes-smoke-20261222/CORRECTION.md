# Evidence Integrity Correction — `lanes-smoke-20261222` (2026-12-22)

## 1. What Was Wrong

An independent pre-launch review of `docs/evidence/lanes-smoke-20261222/` and the Lane A implementation (`src/lane-a-additive-test.ts`, `src/pipeline.ts`) identified five integrity and quality issues:

1. **Pre-written, finding-specific tests were presented as overnight-generated (`deterministic_author`):** `generateDeterministicAdditiveTest` in `src/lane-a-additive-test.ts` contained hard-coded branches matching specific Umami findings (`src/openapi/coverage.ts::analyzeContractCoverage` and an `entryMap` table for `src/openapi/coverage.ts::getExpectedPathParameters`, `src/openapi/infer.ts::getPathParameters`, and `src/tracker/error-utils.ts::scrubErrorText`), and `src/input-minimizer.ts` contained a per-finding `KNOWN_PURE_UMAMI_INVOCATIONS` table. Those tests were written during development by a coding AI agent (**Gemini Neon**) with prior knowledge of the findings. Presenting them as overnight-generated in real shifts violates WeMakeDevs Night Shift Rule 09 (no staged demos).
2. **`lane-a-smoke-results.json` mislabeled the `S2871` test as `human_authored`:** No human wrote that test. It was written pre-shift during development by the developer AI agent (**Gemini Neon**) with prior knowledge of the finding (`developer_agent_authored`). In `morning-report.json` / `morning-report.html`, the same test was labeled `deterministic_author`.
3. **Timing assertions (`performance.now()`) could be committed into public Umami PRs:** The `typescript:S8786` additive test template asserted on `performance.now()` growth ratios. Committing wall-clock timing tests into Umami CI is flake-prone on shared runners.
4. **The `typescript:S2871` (`analyzeContractCoverage`) behavioral claim rested on an ordering preference:** Sonar `typescript:S2871` flags a bare `.sort()` without a comparator; it does not establish that Umami's intended order for `duplicateContracts` / `duplicateOperationIds` / `pathParameterMismatches` is `localeCompare` alphabetical order. A codebase grep of `umami-reference` confirmed no consumer, doc, or UI relies on `localeCompare` ordering for `analyzeContractCoverage`. Without a recorded independent source stating that behavior, labeling it `behavioral_replay` is overstated; the honest classification is `static_recheck`.
5. **Kill window in the 6-hour runbook was too early (`15–60s`):** Killing once 15–60 seconds into a 6-hour shift is weak recovery proof compared to randomized kills spread across the shift (`30–300` minutes, `--kills 2`).

## 2. What Changed

- **Finding-specific branches and per-finding tables deleted:** Removed `generateDeterministicAdditiveTest`, `entryMap`, the hard-coded `analyzeContractCoverage` branch, `deterministic_author`, and `KNOWN_PURE_UMAMI_INVOCATIONS` from the shift path (`src/lane-a-additive-test.ts`, `src/input-minimizer.ts`, `src/pipeline.ts`).
- **Honest provenance taxonomy enforced fail-closed:**
  - `template_generated` (requires `templateId` + `templateVersion`): rule-generic AST templates derived solely from code at run time (`s8786_exported_string_fn_timing@1.0.0`).
  - `tirion_authored` (requires `authoringSessionId` + `authoringCostUsd`): isolated Tirion test-authoring sessions.
  - `human_authored` (requires an explicit named human `authorName`; rejects empty or AI/agent placeholders): tests explicitly supplied by a human via config.
  - `developer_agent_authored`: tests written by a coding agent during development; **refused fail-closed** in `--publish github` shifts and blocked from Morning Report approval.
- **Deterministic PR test guard (no timing tests in PR diffs):** Timing checks remain **frozen controller evidence only** (`commitToPr: false`). `validatePrAdditiveTestNoTimingAssertions` rejects `performance.now()`, `Date.now()`, `process.hrtime()`, `perf_hooks`, `new Date().getTime()`, and `console.time*()` both at Lane A staging (`src/tirion-runner.ts`) and inside `validateRepairScope` (`src/worktree-manager.ts`). PR bodies explicitly state when no deterministic additive test was committed.
- **Independent expected-behavior source requirement for ordering/formatting rules:** `evaluateLaneAExpectedBehaviorSufficiency` requires a recorded independent `documented_contract` or `consumer_contract` (not just a Sonar rule message) for ordering/formatting preference rules (`typescript:S2871`). Otherwise Lane A downgrades cleanly to `static_recheck` with an explicit reason.
- **Minute-scale multi-kill `recovery-proof run`:** Added `--min-kill-delay-min`, `--max-kill-delay-min`, and `--kills <N>` (stratified cryptographically random kill times across the shift, each followed by resume and all 5 invariant checks). Updated the 6h runbook to `--min-kill-delay-min 30 --max-kill-delay-min 300 --kills 2`.

## 3. Corrected Provenance & Counts for `lanes-smoke-20261222`

Original files in `docs/evidence/lanes-smoke-20261222/` are preserved unmodified. Corrected Lane A provenance is recorded in [`lane-a-smoke-results.corrected.json`](./lane-a-smoke-results.corrected.json):

| Finding | Original `lane-a-smoke-results.json` | Original `morning-report.json` | Corrected Value |
| --- | --- | --- | --- |
| `typescript:S2871` (`src/openapi/coverage.ts#analyzeContractCoverage`) — Authoring Method | `human_authored` | `deterministic_author` | **`developer_agent_authored`** (`Gemini Neon`, pre-shift, with prior knowledge of the finding) |
| `typescript:S2871` (`src/openapi/coverage.ts#analyzeContractCoverage`) — Evidence Kind | `behavioral_replay` | `behavioral_replay` | **`static_recheck`** (ordering preference without recorded independent consumer/doc source) |
| `typescript:S8786` (`src/openapi/coverage.ts#getExpectedPathParameters`) — Evidence Kind | `static_recheck` | *(not run in 4-task shift)* | `static_recheck` (non-exported helper; pre-written `entryMap` removed) |
| `lanes-smoke-20261222` Shift Behavioral Replays | *(not in file)* | 2 (`S2871` + `api-url` `S8786`) | **1** (`api-url` `S8786` fixture); `S2871` corrected to **`static_recheck`** |

## 4. Replacement Zero-Spend Smoke Evidence

See [`docs/evidence/lanes-smoke-fix-20261222/`](../lanes-smoke-fix-20261222/) for the re-run zero-spend smoke (`--publish local`, labeled fixture repair only, `$0.00` Tirion spend) verifying all fixes end-to-end, including the honest `static_recheck` downgrade for `S2871` (`src/openapi/coverage.ts#analyzeContractCoverage`), `template_generated` and `tirion_authored` provenance rendering, `developer_agent_authored` refusal under `--publish github`, zero timing tests in PR diffs, and pull-the-plug kill/resume passing all 5 invariants.
