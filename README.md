# Nightwatch Replay

Durable overnight autonomous static-finding triage, execution-driven input minimization, out-of-worktree evidence freezing, bounded headless **Tirion** repair, independent differential replay, controller-only GitHub draft PR reconciliation, commit-bound **SonarCloud / SonarQube** PR verification, cryptographic Replay Receipts, and a 9 AM HTML Morning Report — built for **Windows + Node 24 (no Docker)**.

> **Evidence Integrity Notices (`CORRECTION.md`):**
> - **1h Trial (`trial-20261222-1h`):** An independent audit of our initial 1-hour live trial (verifier `0.1.0`) uncovered a synthetic proxy timing loop in `typescript:S8786` minimization, static rule re-checks presented with behavioral replay labels, and stale Sonar gate text in PR bodies. All three defects were fixed in verifier `nightwatch-replay/0.2.0`, every trial PR body (#2–#17) was corrected against real base-vs-head re-verification, and the unmodified original trial artifacts plus full correction audit remain preserved in [`docs/evidence/trial-20261222-1h/CORRECTION.md`](docs/evidence/trial-20261222-1h/CORRECTION.md).
> - **Work-Lanes Smoke (`lanes-smoke-20261222`):** A pre-launch review uncovered finding-specific pre-written tests in Lane A (`deterministic_author` / mislabeled `human_authored` for `typescript:S2871`, actually written pre-shift by developer AI agent Gemini Neon -> `developer_agent_authored`), `performance.now()` timing assertions eligible for PR commits, and an ordering-preference claim on `S2871` without an independent consumer/doc source. Original smoke files are preserved unmodified alongside [`docs/evidence/lanes-smoke-20261222/CORRECTION.md`](docs/evidence/lanes-smoke-20261222/CORRECTION.md) and [`lane-a-smoke-results.corrected.json`](docs/evidence/lanes-smoke-20261222/lane-a-smoke-results.corrected.json), and all fixes are verified in [`docs/evidence/lanes-smoke-fix-20261222/`](docs/evidence/lanes-smoke-fix-20261222/).

---

## What Nightwatch Replay Does

Nightwatch Replay runs unattended overnight against a target repository (verified on [`solnikhil/umami`](https://github.com/solnikhil/umami)), scheduling three complementary autonomous work lanes backed by reproducible evidence you can audit in minutes at 9 AM:

- **Never auto-merges** — every published candidate stays a **Draft PR** until a human explicitly approves (marks ready for review) after inspecting the receipt and live PR head SHA.
- **Never modifies pre-existing tests** — SHA-256 digests of all pre-existing test files are captured before repair; any edit or deletion is rejected fail-closed.
- **Never hides uncertainty** — every candidate is tagged with an explicit `evidenceKind` (`behavioral_replay` vs `static_recheck` vs `rerun_statistics`, verifier `nightwatch-replay/0.3.0`), and rules without a real behavioral oracle record `minimization.status: not_applicable`.
- **Three Work Lanes under one scheduler & spend cap:**
  1. **Sonar Public-Test Lane (`sonar_public_test`):** Safe SonarCloud findings with co-located public unit tests.
  2. **Lane A — Additive Regression Tests (`lane_a_additive_test`):** Safe SonarCloud findings previously skipped as `missing_public_test`. Real shifts allow only **rule-generic runtime AST templates** (`template_generated` with template ID/version) or **isolated Tirion authoring sessions** (`tirion_authored` with session ID and cost; plus explicit human-supplied `human_authored` with a named author; `developer_agent_authored` is forbidden fail-closed under `--publish github`). Pre-freeze validation rejects source-text reads, requires passing negative control, base assertion failure (never import/timeout/env error), and V8 flagged-line hits. Timing-based checks (`performance.now()`) stay strictly as **frozen controller evidence only** and are never committed into PR diffs. Ordering/formatting preference rules (`typescript:S2871`) require a recorded independent consumer/doc source to qualify as `behavioral_replay`, otherwise downgrading cleanly to `static_recheck`.
  3. **Lane B — Flaky Tests (`lane_b_flaky_test`):** Reruns suites `N` times under `TZ=UTC` plus timezone variants, classifies `flaky` only under an explicit statistical rule (`>= 2` failures and `>= 2` passes with 95% Wilson CI), diagnoses assertions/shared state/timers/shuffle order/TZ dependence, repairs only if the root cause is in source code or test setup (verified by `M` candidate reruns with 0 failures and stated confidence under `rerun_statistics`), and publishes a **diagnosis-only** report with **no code PR** whenever the root cause lives inside an existing test file.
- **Diff Policy:** Production changes are capped at **<= 150 changed lines**; additive regression test lines (new files not in `baseCommit`) are counted separately (**<= 300 changed lines**).
- **Survives crashes and hard kills** — durable `@future-agi/omega-core` checkpoints + SQLite WAL prelaunch spend reservations + idempotent PR reconciliation ensure a killed shift resumes cleanly with zero duplicate PRs, zero double-charged reservations, and zero orphaned worker processes.

---

## Architecture

```text
SonarCloud Scout (safe rules + public test guard)
        │
        ▼
Input Minimization & Independent Evidence Freeze (outside worktree, 0o400, SHA-256 manifest)
        │
        ▼
Clean Local Worktree (from bare mirror.git; reference repo never mutated)
        │
        ▼
Bounded Headless Tirion Repair (token-free env, prelaunch SQLite WAL spend reserve, max steps/timeout)
        │
        ▼
Independent Verifier (detached baseCommit vs headCommit replay/recheck + protected public tests)
        │
        ▼
Controller-Only Draft PR Staging / Reconciliation (allowlisted fork only, secret-diff audit, no --force)
        │
        ▼
Commit-Bound SonarCloud PR Gate (analyzedCommitSha === headCommit, Quality Gate OK, 0 new issues)
        │
        ▼
Commit-Bound Receipt (SHA-256 + Omega Proof Receipt) ──► 9 AM Morning Report (HTML / JSON / 127.0.0.1 UI)
```

### Key Subsystems

1. **Scout & Safe Triage ([`src/sonar-scout.ts`](src/sonar-scout.ts), [`src/umami-analyzer.ts`](src/umami-analyzer.ts))**
   - Queries the live SonarCloud API (`/api/project_branches/list`, `/api/issues/search`) for open issues (e.g., `solnikhil_umami` — 153 open issues at baseline `71b7be542490`).
   - Hard-filters security vulnerabilities, security hotspots, secret/Docker/workflow rules, sensitive file paths (`auth`, `password`, `api-key`, `secret`, `token`, `crypto`, `session`, `permissions`, `middleware`, `.github/workflows`, `Dockerfile`, `.env`), test files, non-source paths, unsupported rules, and files without a co-located public unit test.
   - Groups co-located same-rule issues by enclosing TypeScript AST symbol and captures live V8 line coverage before repair.
   - Supports `--source local_static` for the local Umami date-helper audit (`UMAMI-DATE-001` + `src/lib/date.test.ts` timezone fixture audit), strictly separated from live SonarCloud findings.

2. **Execution-Driven Minimization & Independent Evidence Freeze ([`src/input-minimizer.ts`](src/input-minimizer.ts), [`src/evidence-freezer.ts`](src/evidence-freezer.ts))**
   - Runs in an isolated, token-free `tsx` subprocess before repair:
     - `binary_search_numeric_boundary` for `typescript:S7767` (`~~` 32-bit overflow boundary, e.g. `2147483648` vs passing neighbor `2147483647`).
     - `s8786_superlinear_growth` for `typescript:S8786` — extracts the real regex literal from target source via TypeScript AST, derives adversarial input templates, and measures 5-run medians across exponential/polynomial ladders against the actual target function (`probeMode: target_function`) or extracted regex (`probeMode: extracted_regex`). Requires consistent super-linear doubling ratios (`>= 2.8x`, tail median `>= 3.0x`, overall `>= 2.5x` linear, largest median `>= 5.0 ms`).
     - `ddmin_array` for `typescript:S2871` and `binary_search_span_ms` for `UMAMI-DATE-001`.
     - Explicit `status: not_applicable` for rules without behavioral minimization (such as `typescript:S7773`, where `Number.parseInt === parseInt` and `Number.parseFloat === parseFloat` have identical ES6+ semantics, `typescript:S6638`, or linear `S8786` regexes).
   - Freezes `finding.json`, `minimization.json`, `repro.test.mjs`, and SHA-256 `manifest.json` strictly **outside** the editable repair worktree (`assertEvidenceOutsideWorktree`, `0o400` permissions).

3. **Omega Checkpoints, Spend Pacing & Crash Recovery ([`src/omega-checkpoints.ts`](src/omega-checkpoints.ts), [`src/ledger-store.ts`](src/ledger-store.ts), [`src/spend-pacing.ts`](src/spend-pacing.ts), [`src/shift-runner.ts`](src/shift-runner.ts))**
   - `@future-agi/omega-core` `SqliteDurableRunStore` is the authoritative stage checkpoint store (`analyzed` -> `evidence_frozen` -> `worktree_prepared` -> `repaired` -> `verified` -> `pr_staged` -> `sonar_evaluated` -> `receipt_bound` -> `report_rendered`) with stale-run crash recovery (`recoverStale`).
   - SQLite WAL ledger (`nightwatch-ledger.sqlite`) enforces atomic `BEGIN IMMEDIATE` prelaunch spend reservations **before** every Tirion launch, even spend pacing across the shift window, per-task exponential backoff, poison-task quarantine after repeated failures, active worker leases, and OS-backed exclusive controller locking (`controller-lock.sqlite`).
   - Unsettled reservations from a hard-killed process are preserved (never erased or double-charged) and counted against the shift budget cap.

4. **Controller vs Worker Credential Boundary ([`src/isolation.ts`](src/isolation.ts), [`src/executable-resolver.ts`](src/executable-resolver.ts), [`src/github-publisher.ts`](src/github-publisher.ts))**
   - **Worker subprocesses** (`tirion`, `tsx`, `vitest`) run with a strict environment allowlist that strips `GH_TOKEN`, `GITHUB_TOKEN`, `SONAR_TOKEN`, `NPM_TOKEN`, and all publishing credentials (`assertWorkerEnvFailClosed`).
   - **Controller-only operations** (GitHub push/PR reconciliation on allowlisted fork `solnikhil/umami`, blocking upstream `umami-software/umami`, diff secret scanning, SonarCloud PR polling, and human Approve promotion) never execute inside worker processes.
   - `git`, `tirion`, `gh`, and `taskkill` are resolved to verified absolute executable paths via pure `node:fs` inspection (`resolveExecutable`).

---

## How Tirion and SonarQube / SonarCloud Are Used

- **Tirion (`src/tirion-runner.ts`):** Runs headlessly per candidate inside an isolated local git worktree with `--mode build --access workspace --shell-sandbox required --prompt-permission-mode fail-on-ask --no-subagents --ephemeral --max-model-requests 12 --timeout 120`, file-read/edit tools allowlisted, shell/web/browser/MCP tools denied, and `TIRION_SESSION_COST_CAP_USD` bound to the SQLite prelaunch reservation. Usage tokens and estimated USD micros are parsed from `--result-file` JSON and settled into the SQLite ledger.
- **SonarCloud / SonarQube (`src/sonar-scout.ts`, `src/sonar-gate.ts`, `.github/workflows/ci.yml`):**
  1. **Target discovery (`solnikhil_umami`):** Live SonarCloud API supplies open issues for triage and ranking.
  2. **Candidate PR gate (`solnikhil_umami`):** After staging a draft PR, Nightwatch polls `/api/project_pull_requests/list`, `/api/qualitygates/project_status`, and `/api/issues/search` and requires exact `analyzedCommitSha === headCommit`, `qualityGateStatus === 'OK'`, and `newIssuesCount === 0` before a candidate becomes eligible for 9 AM human approval. Unbound, pending, failed, or local-only candidates remain blocked/draft.
  3. **Self-verification CI (`solnikhil_nightwatch-replay`):** GitHub Actions runs `typecheck`, `build`, `test:coverage`, `check:coverage` (`>=80%` LCOV), `SonarSource/sonarqube-scan-action@v9` (CI-based analysis; Automatic Analysis disabled), and `tools/verify-sonar-ci.mjs` on every PR.

---

## Evidence Kinds & Their Limits (`nightwatch-replay/0.3.0`)

Every receipt, PR body, CLI output, 9 AM single-run report, and Morning Report card explicitly distinguishes three evidence kinds:

| `evidenceKind` | What It Proves | When Assigned | What It Does **Not** Claim |
| --- | --- | --- | --- |
| **`behavioral_replay`** | Real target code fails the frozen oracle on `baseCommit` (via assertion or proven super-linear growth) and passes on `headCommit` with zero regression on protected public tests. | `typescript:S7767`, `UMAMI-DATE-001`, `typescript:S8786` (`probeMode === 'target_function'`), and **Lane A** validated additive regression tests backed by an independent expected-behavior source (negative control PASS, base assertion FAIL, V8 coverage confirmed, no source-text reading, candidate PASS; timing checks stay controller-only and are never committed to PRs). | Does not prove absence of bugs outside the tested oracle and public/additive test suite. Ordering/formatting preference rules (`typescript:S2871`) never qualify from a Sonar rule message alone. |
| **`static_recheck`** | The flagged static construct (e.g. bare `parseInt`/`parseFloat` for `S7773`, or a backtracking regex inside a framework/DB/React-coupled function, or a Lane A test that failed pre-freeze validation) is removed in `headCommit`, protected public tests pass, and Sonar PR gate passes. | `typescript:S7773`, `typescript:S6638`, `typescript:S2871` static fallback, `typescript:S8786` (`extracted_regex`), and downgraded Lane A findings. | **Not behavioral proof.** Never labeled `"replay fixed"`, `"base reproduced defect"`, `"FAIL (Reproduced)"`, or `"PASS (Fixed)"`. |
| **`rerun_statistics`** | Statistical flake measurement across `N` isolated `TZ=UTC` reruns (plus TZ variants & shuffle-seed order checks) on `baseCommit` vs `M` isolated reruns with `0` failures on `headCommit` (with 95% Wilson CI, 95% Clopper-Pearson upper bound, and binomial p-value), or diagnosis-only human review when root cause is inside an existing test file. | **Lane B** flaky test detection, diagnosis-only reports, and source/setup flaky repairs. | **Not a deterministic `behavioral_replay`.** Never labeled `"behavioral_replay"`, `"FAIL (Reproduced)"`, or `"PASS (Fixed)"`. Passing `M/M` reruns bounds remaining flake rate statistically rather than proving zero flake for all environments. |

---

## Real Evidence & Audit Trail

All evidence below is real, secret-scanned, and reproducible:

- **1-Hour Unattended Trial & Evidence Integrity Correction:**
  - **[`docs/evidence/trial-20261222-1h/CORRECTION.md`](docs/evidence/trial-20261222-1h/CORRECTION.md)** — Full transparent disclosure of the `0.1.0` proxy-oracle/labeling defects, the `0.2.0` fixes, and post-trial real base-vs-head re-verification of all 16 trial PRs (#2–#17): **6** `behavioral_replay` (`target_function`), **5** `static_recheck` (`extracted_regex`), **5** `static_recheck` (`S7773`), **16/16** live SHA-bound SonarCloud PR gates `OK` (`0` new issues), **$1.0835** settled Tirion spend (`$1.4335` committed including 1 preserved unsettled crash reservation).
  - [`docs/evidence/trial-20261222-1h/morning-report.corrected.html`](docs/evidence/trial-20261222-1h/morning-report.corrected.html) & [`morning-report.corrected.json`](docs/evidence/trial-20261222-1h/morning-report.corrected.json) (original unmodified `0.1.0` artifacts preserved alongside).
  - [`docs/evidence/trial-20261222-1h/crash-resume-timeline.md`](docs/evidence/trial-20261222-1h/crash-resume-timeline.md) & [`s8786-recheck-results.json`](docs/evidence/trial-20261222-1h/s8786-recheck-results.json).
- **Live Local-Mode Smoke Test + Randomized Kill/Resume Proof (`verifier 0.2.0`):**
  - [`docs/evidence/smoke-20261222/recovery-proof-report.md`](docs/evidence/smoke-20261222/recovery-proof-report.md) — Real 6m 53s local-mode shift (`--publish local`, `$0.75` hard cap, `$0.1432` actual settled spend, `0` GitHub PRs created) killed ungracefully via `taskkill /T /F` at randomized delay `13.08s`, resumed cleanly with all 5 recovery invariants **PASS** (`2` `behavioral_replay` + `1` `static_recheck` verified).
  - [`docs/evidence/smoke-20261222/morning-report.html`](docs/evidence/smoke-20261222/morning-report.html), [`morning-report.json`](docs/evidence/smoke-20261222/morning-report.json), [`shift-log.jsonl`](docs/evidence/smoke-20261222/shift-log.jsonl).
- **Real Open Draft PRs on [`solnikhil/umami`](https://github.com/solnikhil/umami/pulls):**
  - [PR #1](https://github.com/solnikhil/umami/pull/1) (`typescript:S7767` `parseTime` behavioral replay, SHA-bound Sonar gate OK; recovery decision in [`docs/pr-1-recovery-decision.md`](docs/pr-1-recovery-decision.md)).
  - [PRs #2–#17](https://github.com/solnikhil/umami/pulls) (16 draft PRs from the 1h trial, all bodies refreshed with honest `0.2.0` evidence kinds and SHA-bound Sonar gate status; e.g. [PR #6](https://github.com/solnikhil/umami/pull/6) behavioral `S8786` in `src/lib/share.ts#excludeShareFilterParam`).

---

## Setup on Windows (No Docker)

### Prerequisites
- **Node.js `>= 24.0.0`** (uses built-in `node:sqlite` `DatabaseSync` and `fs.statfsSync`).
- **Git for Windows** (with `core.longpaths=true` handled automatically by Nightwatch).
- For **live repair / GitHub publishing** (not required for unit tests):
  - **Tirion CLI** (`tirion.exe`) with a configured provider profile (e.g. `claude_code`).
  - **GitHub CLI (`gh`)** authenticated with `repo` scope for `--publish github`.
  - A clean local reference checkout of the target repo (e.g. `../umami-reference` with dependencies installed via `pnpm install --frozen-lockfile`; see [`tools/BASELINE.md`](tools/BASELINE.md)).

### Install, Build & Verify (Clean-Room)

```powershell
git clone https://github.com/solnikhil/nightwatch-replay.git
Set-Location nightwatch-replay

npm ci
npm run typecheck
npm run build
npm run test:coverage
npm run check:coverage
```

---

## Usage

### 1. Zero-Spend End-to-End Behavioral Replay Check (`npm run e2e`)

Replays frozen `0.2.0` behavioral bundles for Umami **PR #1** (`typescript:S7767` `parseTime`) and **PR #6** (`typescript:S8786` `excludeShareFilterParam`) against their real base and head commits, validates commit-bound receipts, and exports the Morning Report — **$0.00 Tirion spend and 0 PRs created**:

```powershell
# Assumes ../umami-reference exists (or pass -- --repo <path>)
npm run e2e
```

### 2. Pre-Flight Check Before an Unattended Shift

Checks Tirion CLI & provider availability, GitHub auth scopes, SonarCloud API access, disk space, clean target baseline, controller lock, orphaned Tirion processes, fresh state dir, budget config, and read-only Windows sleep/hibernate settings (**never modifies Windows power settings**):

```powershell
node dist/cli.js preflight `
  --repo ..\umami-reference `
  --state-dir .\.nightwatch-overnight `
  --duration 6h `
  --budget-usd 8 `
  --per-session-cap-usd 0.35 `
  --publish github `
  --github-repo solnikhil/umami
```

### 3. Run an Overnight Shift (All 3 Work Lanes)

```powershell
# Local-only mode (stages commits & receipts locally; 0 pushes, 0 GitHub PRs)
node dist/cli.js shift `
  --repo ..\umami-reference `
  --state-dir .\.nightwatch-local-shift `
  --duration 15m `
  --budget-usd 0.75 `
  --per-session-cap-usd 0.20 `
  --publish local `
  --lanes sonar,lane-a,lane-b `
  --lane-schedule interleaved `
  --source sonarcloud `
  --sonar-project solnikhil_umami `
  --sonar-branch master `
  --tirion-model claude-haiku-4-5-20251001

# Standalone Lane B flaky test detection & diagnosis (zero Tirion spend, read-only)
node dist/cli.js flaky-scan `
  --repo ..\umami-reference `
  --suites src/tracker/index.test.ts,src/tracker/popstate.test.ts,src/lib/date.test.ts,src/lib/two-factor/rate-limit.test.ts `
  --runs 20

# GitHub draft-PR mode (allowlisted fork solnikhil/umami only; never merges)
node dist/cli.js shift `
  --repo ..\umami-reference `
  --state-dir .\.nightwatch-overnight `
  --duration 6h `
  --budget-usd 8 `
  --per-session-cap-usd 0.35 `
  --publish github `
  --lanes sonar,lane-a,lane-b `
  --lane-schedule interleaved `
  --flaky-runs 20 `
  --flaky-candidate-runs 20 `
  --source sonarcloud `
  --sonar-project solnikhil_umami `
  --sonar-branch master `
  --github-repo solnikhil/umami `
  --github-base master `
  --tirion-model claude-haiku-4-5-20251001
```

### 4. Pull-the-Plug Recovery Proof & Real Reboot Test

```powershell
# Automated randomized taskkill /T /F + restart + 5-invariant verification (supports minute windows & --kills 2)
node dist/cli.js recovery-proof run `
  --repo ..\umami-reference `
  --state-dir .\.nightwatch-recovery-proof `
  --duration 6h `
  --budget-usd 8 `
  --per-session-cap-usd 0.35 `
  --publish github `
  --github-repo solnikhil/umami `
  --lanes sonar,lane-a,lane-b `
  --min-kill-delay-min 30 `
  --max-kill-delay-min 300 `
  --kills 2
```

See [`docs/long-run-runbook.md`](docs/long-run-runbook.md) for the full approved 6-hour (`$8.00` hard cap, `$0.35`/session) launch runbook, [`docs/reboot-test.md`](docs/reboot-test.md) for the operator-driven real machine reboot test guide, and [`docs/demo-script.md`](docs/demo-script.md) for the <= 3-minute demo storyboard.

### 5. 9 AM Morning Report Dashboard & CLI Replay

```powershell
# Export self-contained static HTML & JSON Morning Report
node dist/cli.js morning --state-dir .\.nightwatch-overnight

# Launch loopback-only (127.0.0.1) interactive dashboard with live Replay, Approve & Reject
node dist/cli.js serve --state-dir .\.nightwatch-overnight --port 4319

# Independently replay a stored commit-bound receipt from CLI
node dist/cli.js replay --state-dir .\.nightwatch-overnight --run-id <runId>
```

---

## Known Limitations

- **Worker isolation is not an OS security boundary yet:** Environment allowlisting, isolated git worktrees, Tirion `--shell-sandbox required`, and protected-test SHA-256 checks enforce credential separation and test integrity for trusted/semi-trusted repos, but do not substitute for VM/container isolation of untrusted code. On Windows, `node_modules` is linked via a directory junction (a writable filesystem pointer, not a read-only mount). Use a restricted OS account without publishing credentials for untrusted repos.
- **Static re-checks are not behavioral proof:** Rules like `typescript:S7773` (ES6 `Number.parseInt`/`Number.parseFloat` equivalence) or `typescript:S8786` inside framework/DB/React-coupled modules cannot be reproduced as standalone behavioral failures; Nightwatch explicitly tags them `static_recheck` rather than `behavioral_replay`.
- **Supported Sonar rules:** Currently scopes autonomous repairs to 5 low-risk maintainability/reliability TypeScript rules (`typescript:S7767`, `typescript:S8786`, `typescript:S2871`, `typescript:S7773`, `typescript:S6638`) on files with co-located public unit tests. Security vulnerabilities, security hotspots, secrets, Docker, CI workflows, and sensitive paths are always skipped for human review.
- **Host power settings:** `nightwatch preflight` inspects and warns about Windows sleep/hibernate timeouts (especially DC/battery sleep) but intentionally never modifies OS power configuration; keep the machine plugged into AC power for overnight runs.
- **Upstream Umami test flake:** As documented in [`tools/BASELINE.md`](tools/BASELINE.md), `src/tracker/index.test.ts` exhibits intermittent upstream flake and `src/lib/date.test.ts` fails outside `TZ=UTC`; Nightwatch runs protected public tests under `TZ=UTC` scoped to the candidate target's test files.

---

## CI & SonarCloud Quality Gate

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs `typecheck`, `build`, `test:coverage`, and `check:coverage` (`>=80%` LCOV) on every push and PR, uploads `coverage/lcov.info`, runs `SonarSource/sonarqube-scan-action@v9` with [`sonar-project.properties`](sonar-project.properties), and verifies the Compute Engine task, quality gate, coverage, open issues, and read-only security hotspots via [`tools/verify-sonar-ci.mjs`](tools/verify-sonar-ci.mjs).
