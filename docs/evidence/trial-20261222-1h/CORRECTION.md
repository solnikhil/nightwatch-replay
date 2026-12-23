# Evidence Integrity Correction — `trial-20261222-1h` (2026-12-22)

## 1. What Was Wrong

An independent review of `trial-20261222-1h` (verifier `nightwatch-replay/0.1.0`) identified three evidence integrity defects affecting Umami draft PRs **#2–#17** and the original `morning-report.html` / `morning-report.json`:

1. **Synthetic proxy timing oracle in `src/input-minimizer.ts`:** `minimizeS8786OrFallback` never executed Umami's regular expressions or functions. It timed an unrelated CPU loop (`acc += i % 7`) against a single 10 ms threshold and reported the resulting loop count as `minimalInput` / `minimalBoundaryNeighbor` (e.g., `30000 -> 3515`, neighbor `3514` on Umami PR #6). Because that function was also the `default` fallback in `minimizeIndependentInput`, all 11 `typescript:S8786` runs and all 5 `typescript:S7773` runs recorded invented minimization numbers.
2. **Static source-text checks presented as behavioral differential replays:** In `src/evidence-freezer.ts`, the frozen scripts generated during `trial-20261222-1h` for `typescript:S8786` (checking whether the flagged regex literal still appeared in source text) and `typescript:S7773` (checking whether bare `parseInt`/`parseFloat` appeared near the flagged lines) were static checks, not behavioral executions. Receipts, the Morning Report, and PR bodies nevertheless displayed them with `differentialVerdict: fixed`, `"base reproduced defect: true"`, `"FAIL (Reproduced)"`, and `"PASS (Fixed)"`. Only the M2 `parseTime` `typescript:S7767` case (Umami PR #1, reused during the shift and not re-run) was a true behavioral replay during the original run.
3. **Stale Sonar gate text in public Umami PR bodies:** PR bodies were created during Stage 6 (`pr_staged`) before Stage 7 (`sonar_evaluated`) finished and were never pushed back to GitHub afterward, leaving `Sonar PR Candidate Gate: unavailable` in all 16 PR bodies even though SonarCloud later passed and bound to each PR's head SHA.

## 2. What Changed (`nightwatch-replay/0.2.0`)

- **Proxy oracle deleted:** Removed `minimizeS8786OrFallback`, the `acc += i % 7` loop, and the `binary_search_string_length` strategy from `src/input-minimizer.ts` and `src/types.ts`.
- **Real S8786 super-linear growth oracle (`s8786_superlinear_growth`):** Extracts the flagged regex literal from the target repository's real source via TypeScript AST, derives adversarial inputs systematically from the regex pattern, and executes the actual target function (or, when framework/DB/Date-coupled, the extracted regex clearly labeled `probeMode: extracted_regex`) in an isolated subprocess with a hard timeout, 3 JIT warmups, and 5 repeated runs per input size across a doubling/exponential ladder. Super-linear growth is counted only under a robust median-ratio criterion (consecutive doubling ratios >= 2.8x, tail median >= 3.0x, overall scaling >= 2.5x linear, and largest-size median >= 5.0 ms) on base, with candidate showing linear/sub-threshold timing.
- **`not_applicable` minimization:** Rules without behavioral input minimization (including `typescript:S7773`, where `Number.parseInt === parseInt` and `Number.parseFloat === parseFloat` have identical ES6+ semantics, `typescript:S6638`, unknown rules, or S8786 findings where super-linear growth is not reproduced) explicitly record `status: 'not_applicable'` with reason.
- **Explicit `evidenceKind` (`behavioral_replay` | `static_recheck`):** Added across frozen evidence bundles, differential replay results, commit-bound receipts (verifier bumped to `nightwatch-replay/0.2.0`; `baseReproducedDefect` is `false` for `static_recheck`), Omega proof receipts, PR body templates, 9AM run reports, and the Morning Report (badges, wording, filters, and summary counts split by kind). Static re-checks never render `"replay fixed"`, `"base reproduced defect"`, `"FAIL (Reproduced)"`, or `"PASS (Fixed)"`.
- **Legacy v0.1.0 compatibility in Morning Report:** `buildMorningReport` detects legacy `0.1.0` static re-checks and discards legacy proxy-timing minimization records as `not_applicable` without mutating raw trial data.
- **GitHub PR body refresh after Sonar:** Stage 7 (`sonar_evaluated`) now refreshes the GitHub PR body with the final SHA-bound SonarCloud gate status via `updateGitHubPrBody`.
- **Regression tests:** Added `tests/evidence-integrity.test.ts` enforcing that the proxy oracle cannot return and that static re-checks can never be rendered as behavioral replays.

## 3. Corrected Counts

### A. Original Trial Raw Evidence (`trial-20261222-1h`, unmodified `.nightwatch-trial-20261222-1h/`)

Regenerated into [`morning-report.corrected.html`](./morning-report.corrected.html) and [`morning-report.corrected.json`](./morning-report.corrected.json) from the original unmodified trial ledger and Omega stores:

| Metric | Original `morning-report.json` (`0.1.0`) | Corrected `morning-report.corrected.json` (`0.2.0`) |
| --- | ---: | ---: |
| Attempted runs | 19 | 19 |
| Verified candidates (Umami PRs #2–#17) | 16 | 16 |
| **Behavioral replays executed in trial** | *(not split; all 16 labeled replay)* | **0** |
| **Static re-checks executed in trial** | *(not split)* | **16** (11 `S8786`, 5 `S7773`) |
| Valid minimized inputs in trial | 16 *(all proxy-loop numbers)* | **0** (`16` discarded as `not_applicable`) |
| Reused pre-existing PRs (PR #1, M2 `S7767`) | 1 *(behavioral replay from M2)* | 1 *(unchanged; outside trial queue)* |
| Failed / quarantined runs | 3 | 3 |
| Total settled Tirion spend | $1.0835 | $1.0835 |

### B. Post-Trial Re-Verification Against Real Umami Base vs Head Commits (`nightwatch-replay/0.2.0`)

Executed read-only via `git archive` against base `71b7be542490` and each PR's real head commit (full raw measurements saved in [`s8786-recheck-results.json`](./s8786-recheck-results.json)), with live SonarCloud API gate queries and verified public PR body edits saved in [`umami-pr-bodies-before.json`](./umami-pr-bodies-before.json) and [`umami-pr-bodies-after.json`](./umami-pr-bodies-after.json):

- **Behavioral replay confirmed on actual Umami target function (`behavioral_replay`, `probeMode: target_function`):** **6** PRs (**#2, #4, #5, #6, #7, #12**) — plus **PR #1** (`typescript:S7767` `parseTime` from M2, untouched) = **7** total behavioral replays across Umami PRs #1–#17.
  - **Note added 23 December:** PR #12 is fast, but it also changes behaviour. It throws an error on an unmatched `{`, which the old code left alone. The project README therefore counts five regex fixes, not six.
- **Static re-check with extracted base regex benchmark (`static_recheck`, `probeMode: extracted_regex`):** **5** PRs (**#3, #9, #10, #11, #14**) — base extracted regex exhibited real quadratic backtracking (`3.13x–4.07x` per doubling), candidate removed the regex literal, public tests pass, and Sonar gate is OK, but the enclosing function could not be executed standalone against arbitrary strings (Date-only input, Next.js MCP route, Prisma `DATABASE_URL` import requirement, or React hook).
- **Static re-check, minimization `not_applicable` (`static_recheck`, `typescript:S7773`):** **5** PRs (**#8, #13, #15, #16, #17**) — `Number.parseInt` / `Number.parseFloat` has identical ES6+ runtime semantics to global `parseInt` / `parseFloat`.
- **Live SonarCloud PR Gate (queried 2026-12-22):** **16 / 16 `passed` (`OK`, `0` new issues, SHA-bound to exact head commit)**.

| PR | Rule | File & Symbol | Post-Trial Evidence Kind | Probe / Minimization Result | Base -> Candidate Real Measurement (`n=1000..8000`, 5-run medians) | Live Sonar Gate (SHA-bound) |
| --- | --- | --- | --- | --- | --- | --- |
| #2 | `S8786` | `src/lib/api-url.ts:9` (`trimTrailingSlash` via `getApiUrl`) | `behavioral_replay` | `target_function` reproduced (`'/'.repeat(n) + 'a'`) | Base `2.08ms -> 125.46ms` (`4.01x`/2x) vs Head `0.008ms` | `passed` (`OK`, 0 new, `bc0e5c3d5a67`) |
| #3 | `S8786` | `src/lib/charts.ts:17` (`renderDateLabels`) | `static_recheck` | `extracted_regex` (`/\W*20\d{2}\W*/`); Date-only fn | Base regex `1.67ms -> 86.19ms` (`4.07x`/2x); removed in head | `passed` (`OK`, 0 new, `6b3b24863c22`) |
| #4 | `S8786` | `src/lib/match-configured-path.ts:14` (`normalizeBasePath` via `matchesConfiguredPath`) | `behavioral_replay` | `target_function` reproduced (`'a' + '/'.repeat(n) + 'a'`) | Base `0.92ms -> 55.74ms` (`4.19x`/2x) vs Head `0.006ms` | `passed` (`OK`, 0 new, `1de043d9ec4b`) |
| #5 | `S8786` | `src/lib/params.ts:79` (`filtersObjectToArray`) | `behavioral_replay` | `target_function` reproduced (`'0'.repeat(n) + 'a'`) | Base `1.11ms -> 69.78ms` (`4.46x`/2x) vs Head `0.006ms` | `passed` (`OK`, 0 new, `f1d139eb0373`) |
| #6 | `S8786` | `src/lib/share.ts:17` (`excludeShareFilterParam`) | `behavioral_replay` | `target_function` reproduced (`'0'.repeat(n) + 'a'`) | Base `2.09ms -> 54.49ms` (`3.46x`/2x) vs Head `0.002ms` | `passed` (`OK`, 0 new, `ff8187ae0bb3`) |
| #7 | `S8786` | `src/lib/params.ts:155` (`parsePropertyFilters`) | `behavioral_replay` | `target_function` reproduced (`'0'.repeat(n) + 'a'`) | Base `0.93ms -> 53.76ms` (`3.83x`/2x) vs Head `0.034ms` | `passed` (`OK`, 0 new, `d28bfa3d4187`) |
| #8 | `S7773` | `src/lib/colors.ts:30` (`hex2RGB`) | `static_recheck` | `not_applicable` (`Number.parseInt === parseInt`) | Static construct removed; 13 public tests pass | `passed` (`OK`, 0 new, `93a5652c783f`) |
| #9 | `S8786` | `src/app/mcp/route.ts:29` (`<module>`) | `static_recheck` | `extracted_regex` (`/\/+$/`); Next.js MCP route | Base regex `1.66ms -> 63.59ms` (`3.13x`/2x); removed in head | `passed` (`OK`, 0 new, `2bdecc72707f`) |
| #10 | `S8786` | `src/lib/request.ts:46` (`parseRequest`) | `static_recheck` | `extracted_regex` (`/\d+$/`); Prisma import requires `DATABASE_URL` | Base regex `1.36ms -> 70.13ms` (`3.37x`/2x); removed in head | `passed` (`OK`, 0 new, `fdc4129ff501`) |
| #11 | `S8786` | `src/lib/request.ts:118` (`getRequestFilters`) | `static_recheck` | `extracted_regex` (`/\d+$/`); Prisma import requires `DATABASE_URL` | Base regex `1.03ms -> 56.27ms` (`4.03x`/2x); removed in head | `passed` (`OK`, 0 new, `744105f9ae3f`) |
| #12 | `S8786` | `packages/api-client/src/http.ts:23` (`buildPath`) | `behavioral_replay` | `target_function` reproduced (`'{'.repeat(n)`) | Base `1.16ms -> 50.22ms` (`3.61x`/2x) vs Head `0.007ms` (throws fast on unmatched `{`) | `passed` (`OK`, 0 new, `0518a4ffa5c8`) |
| #13 | `S7773` | `src/lib/data.ts:46` (`getStringValue`) | `static_recheck` | `not_applicable` (`Number.parseFloat === parseFloat`) | Static construct removed; 11 public tests pass | `passed` (`OK`, 0 new, `d5a688a97d4a`) |
| #14 | `S8786` | `src/components/hooks/useFilters.ts:65` (`useFilters`) | `static_recheck` | `extracted_regex` (`/\d+$/`); React hook context | Base regex `0.93ms -> 59.75ms` (`3.93x`/2x); removed in head | `passed` (`OK`, 0 new, `95164d1bd4a3`) |
| #15 | `S7773` | `src/lib/clickhouse.ts:333` (`getPropertyFilterQuery`) | `static_recheck` | `not_applicable` (`Number.parseFloat === parseFloat`) | Static construct removed; 61 public tests pass | `passed` (`OK`, 0 new, `8fc8dd3f0fac`) |
| #16 | `S7773` | `src/lib/clickhouse.ts:454` (`getEventPropertyFilterQuery`) | `static_recheck` | `not_applicable` (`Number.parseFloat === parseFloat`) | Static construct removed; 61 public tests pass | `passed` (`OK`, 0 new, `546e9216848b`) |
| #17 | `S7773` | `src/lib/clickhouse.ts:577` (`getSessionPropertyFilterQuery`) | `static_recheck` | `not_applicable` (`Number.parseFloat === parseFloat`) | Static construct removed; 61 public tests pass | `passed` (`OK`, 0 new, `bd1c650e8740`) |

## 4. Preserved vs Added Evidence Files

- **Original files kept unmodified at audit time** (the published shift log subsequently replaced the local workspace prefix with `<workspace>`): `morning-report.html`, `morning-report.json`, `ledger-summary.json`, `spend-ledger.json`, `shift-log.jsonl`, `crash-resume-timeline.md`, and the raw `.nightwatch-trial-20261222-1h/` state directory.
- **Added correction files:**
  - `docs/evidence/trial-20261222-1h/CORRECTION.md` (this document)
  - `docs/evidence/trial-20261222-1h/morning-report.corrected.html`
  - `docs/evidence/trial-20261222-1h/morning-report.corrected.json`
  - `docs/evidence/trial-20261222-1h/s8786-recheck-results.json`
  - `docs/evidence/trial-20261222-1h/umami-pr-bodies-before.json`
  - `docs/evidence/trial-20261222-1h/umami-pr-bodies-after.json`
