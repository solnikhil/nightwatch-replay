# Nightwatch Replay

**An overnight repair crew that shows its proof and never merges.** Omega coordinates six roles, Tirion writes every fix, and SonarQube has to pass the exact commit. When a bug can be reproduced, you replay the same input before and after the fix. When it can't, the report says so and the PR stays a draft. It runs on Windows and Node 24, without Docker.

[Morning Report](runs/2026-12-23-omega-crew-shift-v3-corrected/summary.md) · [Run log](runs/night-shift.log) · [All evidence](runs/README.md) · [SonarQube Cloud](https://sonarcloud.io/dashboard?id=solnikhil_nightwatch-replay) · [Umami draft PRs](https://github.com/solnikhil/umami/pulls)

## Results

| What happened | Proof | Limit |
| --- | --- | --- |
| **Five slow regular expressions fixed.** An 8,000-character input went from 54–125 ms to under 0.1 ms. Public tests and SonarQube pass on each commit. | [Measurements](docs/evidence/trial-20261222-1h/CORRECTION.md) · [Re-check: same output on 300,000 random inputs each](docs/evidence/regex-repairs/recheck-output.txt) · PRs [2](https://github.com/solnikhil/umami/pull/2), [4](https://github.com/solnikhil/umami/pull/4), [5](https://github.com/solnikhil/umami/pull/5), [6](https://github.com/solnikhil/umami/pull/6), [7](https://github.com/solnikhil/umami/pull/7) | Made in the one-hour trial on 22 December, before the current crew, and verified afterwards. A sixth fix, [PR 12](https://github.com/solnikhil/umami/pull/12), is left out because it also changes behaviour: it throws an error on an unmatched `{` that the old code left alone. |
| **6h 30m unattended**, through two forced process kills, for an estimated $0.73. | [Run log](runs/night-shift.log) · [Recovery proof](runs/2026-12-23-omega-crew-shift-v3-corrected/recovery-proof-report.md) | The kills hit a scan and an upstream check, not a repair. |
| **Two kills in the middle of live repairs.** The crew picked both jobs up again and opened no second PR for the same finding. | [Recovery proof](runs/2026-12-23-rehearsal-3-mid-repair-kills/recovery-proof-report.md) | A separate 30-minute rehearsal. The interrupted Tirion session starts over. Two of its PRs, for different findings, contain [the same patch](#known-limitations). |
| **Four draft PRs, none approved.** SonarQube passed all four, but no public test covered them. | [Morning Report](runs/2026-12-23-omega-crew-shift-v3-corrected/summary.md) | They are small static fixes, and [PR 50](https://github.com/solnikhil/umami/pull/50) should not be approved. |
| **Compared with one plain Tirion prompt** on the same 17 findings. The plain prompt offered 17 patches, and two break the build or types. The crew offered four, and none do. It also wrongly held back four good fixes. | [Comparison](runs/2026-12-23-plain-prompt-baseline/README.md) | One run per finding. |

Try it without spending anything: [replay two frozen bugs](#1-zero-spend-end-to-end-behavioral-replay-check-npm-run-e2e).

## What Nightwatch Replay Does

The crew handles three kinds of maintenance work under a shared spend cap.

- **Never auto-merges.** PRs are draft by default. Automated promotion requires explicit `--allow-promote-ready` opt-in and both a passing commit-bound SonarQube gate and passing public tests.
- **Protects pre-existing tests.** Verification compares SHA-256 digests against a clean base checkout and rejects edits or deletions.
- **Distinguishes evidence from a skipped check.** Recorded evidence kinds are `behavioral_replay`, `static_recheck`, and `rerun_statistics`; test outcomes distinguish `pass`, `fail`, and `not_run`.
- **Three work lanes (not separate schedulers):**
  1. **Sonar Public-Test Lane (`sonar_public_test`):** Safe SonarCloud findings with co-located public unit tests.
  2. **Lane A — Additive Regression Tests (`lane_a_additive_test`):** Safe SonarCloud findings previously skipped as `missing_public_test`. Real shifts allow only **rule-generic runtime AST templates** (`template_generated` with template ID/version) or **isolated Tirion authoring sessions** (`tirion_authored` with session ID and cost; plus explicit human-supplied `human_authored` with a named author; `developer_agent_authored` is forbidden fail-closed under `--publish github`). Pre-freeze validation rejects source-text reads, requires passing negative control, base assertion failure (never import/timeout/env error), and V8 flagged-line hits. Timing-based checks (`performance.now()`) stay strictly as **frozen controller evidence only** and are never committed into PR diffs. Ordering/formatting preference rules (`typescript:S2871`) require a recorded independent consumer/doc source to qualify as `behavioral_replay`, otherwise downgrading cleanly to `static_recheck`.
  3. **Lane B — Flaky Tests (`lane_b_flaky_test`):** Reruns suites `N` times under `TZ=UTC` plus timezone variants, classifies `flaky` only under an explicit statistical rule (`>= 2` failures and `>= 2` passes with 95% Wilson CI), diagnoses assertions/shared state/timers/shuffle order/TZ dependence, repairs only if the root cause is in source code or test setup (verified by `M` candidate reruns with 0 failures and stated confidence under `rerun_statistics`), and publishes a **diagnosis-only** report with **no code PR** whenever the root cause lives inside an existing test file.
- **Diff Policy:** Production changes are capped at **<= 150 changed lines**; additive regression test lines (new files not in `baseCommit`) are counted separately (**<= 300 changed lines**).
- **Designed to resume after interruptions.** Durable handoffs and journaled steps support resume, SQLite WAL reservations keep unsettled spend counted against the cap, and PR reconciliation checks for existing work before publishing.

---

## Architecture

```text
Controller (starts Scout and requests the final report)

Scout ──► Fixer ──► Verifier ──► Publisher ──► Watcher
           ▲           │                        │
           └───────────┘ one repair retry       └──► Scout (scheduled tick)

Fixer / Verifier / Publisher / Watcher ──► Reporter
```

| Role | What it does |
| --- | --- |
| **[Scout](src/crew/roles/scout.ts)** | Triages live SonarCloud issues and flaky suites. Skips jobs already in the journal or covered by an open PR. |
| **[Fixer](src/crew/roles/fixer.ts)** | Freezes evidence outside the editable worktree and runs bounded headless `tirion --prompt` in an isolated, token-free Git worktree under pre-reserved budget caps. |
| **[Verifier](src/crew/roles/verifier.ts)** | Independently replays or rechecks the candidate commit from a clean detached checkout, enforces protected-test SHA-256 integrity, and records `pass` / `fail` / `not_run`. It sends at most one rejection back to Fixer, then escalates a second rejection as `needs_human`. |
| **[Publisher](src/crew/roles/publisher.ts)** | Opens or reuses draft PRs carrying the crew marker and persists commit-bound SonarQube gate evaluations in `SonarGateStore`. Keeps PRs draft unless `--allow-promote-ready` is explicitly set and both the gate and public tests pass. Records `never_analysed` when the bounded wait ends without analysis, without blocking the shift on polling. |
| **[Watcher](src/crew/roles/watcher.ts)** | Uses Omega's durable schedule to requeue unanalysed PRs for polling and wake Scout for new work. With drift inputs, checks upstream for `broken`, `conflict`, or `obsolete` candidates; in watch mode, reruns flaky suites across timezones. |
| **[Reporter](src/crew/roles/reporter.ts)** | Builds `crew-report.md`, `morning-report.html`, and `morning-report.json` from recorded state only. Lists problems first, then shows each job's role-to-role handoffs, service-limit pauses, and each PR's latest recorded state and history. `--runs-dir` exports redacted copies and a readable run log. |

### Omega durability and isolation

The lockfile uses **`@future-agi/omega-core` 1.9.0**:

- [`FileAgentMailboxStore`](src/crew/mailbox.ts) backs handoffs with a write-ahead log. The mailbox enforces `allowedPeerEdges`, leases claims, and uses stable delivery IDs to deduplicate retries.
- [`FileOmegaDurableTaskJournalStore`](src/crew/journal.ts) records role steps via `runOmegaDurableTaskEpoch` so a restart can reuse completed work.
- [`planOmegaDurableTaskSchedule`](src/crew/roles/watcher.ts) determines when Watcher's persisted schedule is due.
- [`SqliteOmegaProofReceiptStore`](src/omega-checkpoints.ts) persists Omega proof receipts for commit-bound verification.

A controller lease permits one controller per state directory. The SQLite WAL [spend ledger](src/ledger-store.ts) reserves budget before launching Tirion and retains unsettled reservations after a crash. [Worker subprocesses](src/isolation.ts) run with an environment allowlist that strips publishing credentials. Pushes, draft PR reconciliation on the allowlisted fork `solnikhil/umami`, and SonarCloud gate polling stay on the controller side.

---

## AI Tools Used

- **Tirion — main build tool and overnight repair agent.** Tirion designed and built the six-role Omega Crew core ([`src/crew/`](src/crew/)), the drift and watch engines ([`src/drift-lane.ts`](src/drift-lane.ts), [`src/drift-command.ts`](src/drift-command.ts), [`src/watch-shift.ts`](src/watch-shift.ts), [`src/runs-export.ts`](src/runs-export.ts)), and the helper extraction and legacy-core removal ([`src/evidence-prep.ts`](src/evidence-prep.ts), [`src/pr-markdown.ts`](src/pr-markdown.ts), [`src/scoped-tirion.ts`](src/scoped-tirion.ts)). Fixer uses Tirion for every live headless repair session. See the [recorded sessions and the commits they made](docs/tirion-build-sessions.md), the [design plan](docs/omega-crew-plan.md) and the [build briefs](docs/tirion-briefs/).
- **Claude Code, OpenAI Codex, and Gemini — supporting tools.** They helped with initial scaffolding, early modules (`sonar-scout`, `sonar-gate`, `morning-report`, `ledger-store`, `evidence-freezer`, `lane-a-additive-test`, and `lane-b-flaky-test`), architecture planning, independent code audits, and test review.

## How Tirion and SonarQube / SonarCloud Are Used

- **Tirion (`src/tirion-runner.ts`):** Runs headlessly per candidate inside an isolated local git worktree with `--mode build --access workspace --shell-sandbox required --prompt-permission-mode fail-on-ask --no-subagents --ephemeral --max-model-requests 12 --timeout 120` by default, with file-read/edit tools allowlisted, shell/web/browser/MCP tools denied, and `TIRION_SESSION_COST_CAP_USD` bound to the SQLite prelaunch reservation. Usage tokens and estimated USD micros are parsed from `--result-file` JSON and settled into the SQLite ledger.
- **SonarCloud / SonarQube (`src/sonar-scout.ts`, `src/sonar-gate.ts`, `.github/workflows/ci.yml`):**
  1. **Target discovery (`solnikhil_umami`):** Live SonarCloud API supplies open issues for triage and ranking.
  2. **Candidate PR gate (`solnikhil_umami`):** After staging a draft PR, Nightwatch polls `/api/project_pull_requests/list`, `/api/qualitygates/project_status`, and `/api/issues/search` and requires exact `analyzedCommitSha === headCommit`, `qualityGateStatus === 'OK'`, and `newIssuesCount === 0` for a passing Sonar gate. The Publisher also requires public tests to pass for promotion; even then, automatic promotion is opt-in. Unbound, pending, failed, and never-analysed PRs stay draft. Local-only candidates have no GitHub PR.
  3. **Self-verification CI (`solnikhil_nightwatch-replay`):** GitHub Actions runs `typecheck`, `build`, `test:coverage`, `check:coverage` (`>=80%` LCOV), `SonarSource/sonarqube-scan-action@v9` (CI-based analysis; Automatic Analysis disabled), and `tools/verify-sonar-ci.mjs` on every PR.

---

## Evidence Kinds & Their Limits (`nightwatch-replay/0.3.0`)

Replay receipts and reports distinguish three evidence kinds. An evidence kind describes the check, not the result of public tests or the Sonar gate. Check the recorded verdicts separately; `not_run` is not a pass.

| `evidenceKind` | What It Proves | When Assigned | What It Does **Not** Claim |
| --- | --- | --- | --- |
| **`behavioral_replay`** | Real target code fails the frozen oracle on `baseCommit` (via assertion or proven super-linear growth) and passes on `headCommit`. Any public-test pass is recorded separately. | `typescript:S7767`, `UMAMI-DATE-001`, `typescript:S8786` (`probeMode === 'target_function'`), and **Lane A** validated additive regression tests backed by an independent expected-behavior source (negative control PASS, base assertion FAIL, V8 coverage confirmed, no source-text reading, candidate PASS; timing checks stay controller-only and are never committed to PRs). | Does not prove absence of bugs outside the tested oracle and public/additive test suite. Ordering/formatting preference rules (`typescript:S2871`) never qualify from a Sonar rule message alone. |
| **`static_recheck`** | The flagged static construct (e.g. bare `parseInt`/`parseFloat` for `S7773`, or a backtracking regex inside a framework/DB/React-coupled function, or a Lane A test that failed pre-freeze validation) is removed in `headCommit`. Public tests and the Sonar PR gate are separate checks. | `typescript:S7773`, `typescript:S6638`, `typescript:S2871` static fallback, `typescript:S8786` (`extracted_regex`), and downgraded Lane A findings. | **Not behavioral proof.** Never labeled `"replay fixed"`, `"base reproduced defect"`, `"FAIL (Reproduced)"`, or `"PASS (Fixed)"`. |
| **`rerun_statistics`** | Statistical flake measurement across `N` isolated `TZ=UTC` reruns (plus TZ variants & shuffle-seed order checks) on `baseCommit` vs `M` isolated reruns with `0` failures on `headCommit` (with 95% Wilson CI, 95% Clopper-Pearson upper bound, and binomial p-value), or diagnosis-only human review when root cause is inside an existing test file. | **Lane B** flaky test detection, diagnosis-only reports, and source/setup flaky repairs. | **Not a deterministic `behavioral_replay`.** Never labeled `"behavioral_replay"`, `"FAIL (Reproduced)"`, or `"PASS (Fixed)"`. Passing `M/M` reruns bounds remaining flake rate statistically rather than proving zero flake for all environments. |

---

## Corrections and earlier evidence

We have corrected our own evidence several times. Each correction is published next to what it replaces, and the [evidence index](runs/README.md) covers the long shift.

> **Evidence Integrity Notices (`CORRECTION.md`):**
> - **1h Trial (`trial-20261222-1h`):** An independent audit of our initial 1-hour live trial (verifier `0.1.0`) uncovered a synthetic proxy timing loop in `typescript:S8786` minimization, static rule re-checks presented with behavioral replay labels, and stale Sonar gate text in PR bodies. All three defects were fixed in verifier `nightwatch-replay/0.2.0`, every trial PR body (#2–#17) was corrected against real base-vs-head re-verification, and the original trial artifacts (with the path redaction described below) plus full correction audit remain preserved in [`docs/evidence/trial-20261222-1h/CORRECTION.md`](docs/evidence/trial-20261222-1h/CORRECTION.md).
> - **Work-Lanes Smoke (`lanes-smoke-20261222`):** A pre-launch review uncovered finding-specific pre-written tests in Lane A (`deterministic_author` / mislabeled `human_authored` for `typescript:S2871`, actually written pre-shift by developer AI agent Gemini Neon -> `developer_agent_authored`), `performance.now()` timing assertions eligible for PR commits, and an ordering-preference claim on `S2871` without an independent consumer/doc source. Original smoke files are preserved unmodified alongside [`docs/evidence/lanes-smoke-20261222/CORRECTION.md`](docs/evidence/lanes-smoke-20261222/CORRECTION.md) and [`lane-a-smoke-results.corrected.json`](docs/evidence/lanes-smoke-20261222/lane-a-smoke-results.corrected.json), and all fixes are verified in [`docs/evidence/lanes-smoke-fix-20261222/`](docs/evidence/lanes-smoke-fix-20261222/).

**Privacy note.** Three archived shift logs (smoke, lanes-smoke-fix and the one-hour trial) use `<workspace>` in place of the local checkout parent. This is the only change to those log copies. The original correction notices describe the evidence at the time of each audit.

The runs below are from before the six-role crew.

- **1-Hour Unattended Trial & Evidence Integrity Correction:**
  - **[`docs/evidence/trial-20261222-1h/CORRECTION.md`](docs/evidence/trial-20261222-1h/CORRECTION.md)** — Full transparent disclosure of the `0.1.0` proxy-oracle/labeling defects, the `0.2.0` fixes, and post-trial real base-vs-head re-verification of all 16 trial PRs (#2–#17): **6** `behavioral_replay` (`target_function`), **5** `static_recheck` (`extracted_regex`), **5** `static_recheck` (`S7773`), **16/16** live SHA-bound SonarCloud PR gates `OK` (`0` new issues), **$1.0835** settled Tirion spend (`$1.4335` committed including 1 preserved unsettled crash reservation).
  - [`docs/evidence/trial-20261222-1h/morning-report.corrected.html`](docs/evidence/trial-20261222-1h/morning-report.corrected.html) & [`morning-report.corrected.json`](docs/evidence/trial-20261222-1h/morning-report.corrected.json) (original unmodified `0.1.0` artifacts preserved alongside).
  - [`docs/evidence/trial-20261222-1h/crash-resume-timeline.md`](docs/evidence/trial-20261222-1h/crash-resume-timeline.md) & [`s8786-recheck-results.json`](docs/evidence/trial-20261222-1h/s8786-recheck-results.json).
- **Live Local-Mode Smoke Test + Randomized Kill/Resume Proof (`verifier 0.2.0`):**
  - [`docs/evidence/smoke-20261222/recovery-proof-report.md`](docs/evidence/smoke-20261222/recovery-proof-report.md) — Real 6m 53s local-mode shift (`--publish local`, `$0.75` hard cap, `$0.1432` actual settled spend, `0` GitHub PRs created) killed ungracefully via `taskkill /T /F` at randomized delay `13.08s`, resumed cleanly with all 5 recovery invariants **PASS** (`2` `behavioral_replay` + `1` `static_recheck` verified).
  - [`docs/evidence/smoke-20261222/morning-report.html`](docs/evidence/smoke-20261222/morning-report.html), [`morning-report.json`](docs/evidence/smoke-20261222/morning-report.json), [`shift-log.jsonl`](docs/evidence/smoke-20261222/shift-log.jsonl).
- **Draft PRs recorded on [`solnikhil/umami`](https://github.com/solnikhil/umami/pulls):**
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

See [the environment reference](.env.example) for optional controller credentials. The CLI reads the process environment directly.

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

This replays two real bugs, from Umami [PR 1](https://github.com/solnikhil/umami/pull/1) and [PR 6](https://github.com/solnikhil/umami/pull/6), on the code before and after each fix. It spends nothing and opens no PRs. You need Node 24 and Git, but not Tirion, Docker or a database.

Run this in PowerShell from an empty folder with a short path, such as `C:\nw`:

```powershell
git clone https://github.com/solnikhil/nightwatch-replay.git
git -c core.longpaths=true clone https://github.com/solnikhil/umami.git umami-reference

# Umami only installs with pnpm 12.3.4. This keeps it out of your global tools.
npm install --prefix pnpm-tool pnpm@12.3.4
Set-Location umami-reference
..\pnpm-tool\node_modules\.bin\pnpm.cmd install --frozen-lockfile

Set-Location ..\nightwatch-replay
npm ci
npm run build
npm run e2e -- --repo ..\umami-reference
```

The output should show `"passed": true` and `"differentialVerdict": "fixed"` twice. If it says `not_reproduced_on_base`, Umami's dependencies are probably missing, so check that the `pnpm.cmd install` step succeeded.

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

### 3. Run the Omega Crew (All Three Work Lanes)

These `shift` commands can spend Tirion budget, even with `--publish local`. Without `--watch`, a shift can finish when idle; with it, Watcher continues checking for work until the deadline unless stopped. Scout admits up to five jobs per shift by default (`--max-tasks` changes the admission cap).

Scout reads one SonarQube issue page per tick and does not run flaky detection. If there are more than 500 issues, subsequent watch ticks rotate through the first two pages. With Lane B enabled, Watcher takes turns with the repair crew, saves each completed suite/timezone piece, and resumes those totals after a restart. Without `--watch`, it stops sampling once each suite reaches `--flaky-runs` in each timezone. When one timezone reaches the threshold and shows flakiness, Scout diagnoses the suite once per commit. Diagnosis-only findings appear in the Morning Report without creating a repair job.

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
  --runs-dir .\runs\local-shift `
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
  --watch `
  --runs-dir .\runs\overnight `
  --flaky-runs 20 `
  --flaky-candidate-runs 20 `
  --sonar-project solnikhil_umami `
  --sonar-branch master `
  --github-repo solnikhil/umami `
  --github-base master `
  --tirion-model claude-haiku-4-5-20251001
```

The `--runs-dir` examples export a redacted `run-log.txt`, `summary.md`, `morning-report.html`, and `morning-report.json`. Review exports before committing; keep live state, databases, and worktrees out of Git.

### 4. Check Upstream Drift

`--receipts` takes one or more comma-separated **prior state directories** with receipt-bearing PRs, not the redacted `runs/` exports. Use these three drift options on `shift` as well to enable drift checks during a crew run.

```powershell
node dist/cli.js drift `
  --repo ..\umami-reference `
  --state-dir .\.nightwatch-drift-check `
  --receipts .\.nightwatch-prior `
  --upstream-url https://github.com/umami-software/umami.git `
  --upstream-ref master
```

### 5. Pull-the-Plug Recovery Proof & Real Reboot Test

```powershell
# Schedule two randomized process-tree kills and verify recovery after each restart.
node dist/cli.js recovery-proof run --kills 2 `
  --repo ..\umami-reference `
  --state-dir .\.nightwatch-recovery-proof `
  --duration 6h `
  --budget-usd 8 `
  --per-session-cap-usd 0.35 `
  --publish github `
  --github-repo solnikhil/umami `
  --lanes sonar,lane-a,lane-b `
  --watch `
  --min-kill-delay-min 30 `
  --max-kill-delay-min 300
```

See [`docs/long-run-runbook.md`](docs/long-run-runbook.md) for the full approved 6-hour (`$8.00` hard cap, `$0.35`/session) launch runbook, [`docs/reboot-test.md`](docs/reboot-test.md) for the operator-driven real machine reboot test guide, and [`docs/demo-script.md`](docs/demo-script.md) for the <= 3-minute demo storyboard.

### 6. 9 AM Morning Report Dashboard & CLI Replay

```powershell
# The crew writes crew-report.md and reports/morning-report.{html,json} at shift end.
# To generate a separate Morning Report from the saved state:
node dist/cli.js morning --state-dir .\.nightwatch-overnight `
  --out .\.nightwatch-overnight\morning-export.html `
  --json-out .\.nightwatch-overnight\morning-export.json

# Launch loopback-only (127.0.0.1) interactive dashboard with live Replay, Approve & Reject
node dist/cli.js serve --state-dir .\.nightwatch-overnight --port 4319

# Inspect available receipt run IDs, then replay one against its stored commits.
node dist/cli.js inspect --state-dir .\.nightwatch-overnight
node dist/cli.js replay --state-dir .\.nightwatch-overnight --run-id 'REPLACE_WITH_RECEIPT_RUN_ID'
```

---

## Known Limitations

- **Duplicate patches:** Nightwatch checks for duplicates by SonarQube issue, not by patch. When several issues sit in one function, the crew can fix all of them for each issue and open identical PRs. On Umami, PRs 39, 41, 44 and 50 contain the same patch, and so do 34 and 36.
- **Worker isolation is not an OS security boundary yet:** Environment allowlisting, isolated git worktrees, Tirion `--shell-sandbox required`, and protected-test SHA-256 checks enforce credential separation and test integrity for trusted/semi-trusted repos, but do not substitute for VM/container isolation of untrusted code. On Windows, `node_modules` is linked via a directory junction (a writable filesystem pointer, not a read-only mount). Use a restricted OS account without publishing credentials for untrusted repos.
- **Static re-checks are not behavioral proof:** Rules like `typescript:S7773` (ES6 `Number.parseInt`/`Number.parseFloat` equivalence) or `typescript:S8786` inside framework/DB/React-coupled modules cannot be reproduced as standalone behavioral failures; Nightwatch explicitly tags them `static_recheck` rather than `behavioral_replay`.
- **Supported Sonar rules:** Currently scopes autonomous repairs to eight TypeScript rules. Four (`S7767`, `S8786`, `S2871`, `S7773`) need co-located public tests or Lane A's additive-test policy. Four more (`S9383`, `S7727`, `S3923`, `S6638`) are checked with the TypeScript compiler, and stay in draft when no public test covers them. Security vulnerabilities, security hotspots, secrets, Docker, CI workflows, and sensitive paths are skipped for human review.
- **Generated files in clean checkouts:** Nightwatch does not run the target's code generators. Umami tests that import the generated Prisma client cannot load, so those repairs are reported as blocked by setup rather than judged.
- **Host power settings:** `nightwatch preflight` inspects and warns about Windows sleep/hibernate timeouts (especially DC/battery sleep) but intentionally never modifies OS power configuration; keep the machine plugged into AC power for overnight runs.
- **Upstream Umami test flake:** As documented in [`tools/BASELINE.md`](tools/BASELINE.md), `src/tracker/index.test.ts` exhibits intermittent upstream flake and `src/lib/date.test.ts` fails outside `TZ=UTC`; Nightwatch runs protected public tests under `TZ=UTC` scoped to the candidate target's test files.

---

## CI & SonarCloud Quality Gate

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs `typecheck`, `build`, `test:coverage`, and `check:coverage` (`>=80%` LCOV) on pushes to `main`, pull requests, and manual dispatches, uploads `coverage/lcov.info`, runs `SonarSource/sonarqube-scan-action@v9` with [`sonar-project.properties`](sonar-project.properties), and verifies the Compute Engine task, quality gate, coverage, open issues, and read-only security hotspots via [`tools/verify-sonar-ci.mjs`](tools/verify-sonar-ci.mjs).

## License

[MIT](LICENSE).
