# Nightwatch Replay

Durable overnight autonomous static-finding triage, automatic input minimization, independent evidence freezing, bounded headless Tirion repair, differential replay, controller-only GitHub draft PR reconciliation, candidate SHA-bound SonarCloud PR verification, commit-bound receipts, and 9AM HTML dashboard — built for Windows + Node 24 (no Docker).

> **Isolation boundary note:** Environment filtering and isolated git worktrees enforce token-free worker execution and protected-test integrity, but do not substitute for OS-level sandboxing of untrusted repositories. On Windows, `node_modules` is linked via a directory junction for local dependency resolution (a writable filesystem pointer, not a read-only mount), and Tirion executes with `--shell-sandbox required --prompt-permission-mode fail-on-ask`. Use a restricted worker account without publishing credentials for untrusted candidate execution. See [baseline setup and observed failures](tools/BASELINE.md).

## Architecture (Milestone 2)

1. **Live SonarCloud Scout & Safe Triage (`src/sonar-scout.ts`, `src/umami-analyzer.ts`)**
   - Queries the live SonarCloud public API (`/api/issues/search`, `/api/project_branches/list`) for open findings (e.g. `solnikhil_umami`, 153 open issues).
   - Hard-filters security vulnerabilities, security hotspots, secret/workflow/Docker rules, sensitive paths (`auth`, `password`, `api-key`, `secret`, `token`, `crypto`, `session`, `permissions`, `middleware`, `.github/workflows`, `Dockerfile`, `.env`), non-source files, and untested targets.
   - Groups co-located same-rule issues by enclosing TypeScript AST symbol and ranks safe maintainability/reliability candidates with existing public unit tests and live V8 coverage.
   - Preserves `local_static` mode (`--source local_static`) for the local-only Umami date helper audit (`UMAMI-DATE-001` and `src/lib/date.test.ts` timezone fixture audit), clearly separated from live SonarCloud findings.
2. **Automatic Input Minimization & Independent Evidence Freeze (`src/input-minimizer.ts`, `src/evidence-freezer.ts`)**
   - Runs execution-driven input minimization in an isolated token-free `tsx` subprocess before repair (`binary_search_numeric_boundary` for `typescript:S7767`, `ddmin_array` for `typescript:S2871`, `binary_search_span_ms` for `UMAMI-DATE-001`, `binary_search_string_length` for `typescript:S8786`), recording full path + oracle provenance in `minimization.json`.
   - Freezes `finding.json`, `minimization.json`, `repro.test.mjs`, and SHA-256 `manifest.json` strictly **outside** the editable repair worktree (`assertEvidenceOutsideWorktree`, owner-only `0o400` permissions).
3. **Clean Local Worktree, Fail-Closed Isolation & Absolute Executable Resolution (`src/worktree-manager.ts`, `src/isolation.ts`, `src/executable-resolver.ts`)**
   - Mirrors the read-only reference repository into `<stateDir>/mirror.git` (enabling `core.longpaths=true` on Windows) so the reference checkout is never mutated.
   - Resolves `git`, `tirion`, `gh`, and `taskkill` to verified absolute executable paths via pure `node:fs` inspection (no PATH-based command spawning).
   - Strips controller-only credentials (`GH_TOKEN`, `GITHUB_TOKEN`, `SONAR_TOKEN`, `NPM_TOKEN`, etc.) via strict allowlist + fail-closed assertion (`assertWorkerEnvFailClosed`).
   - Snapshots SHA-256 digests of all pre-existing tests before repair; rejects any modification/deletion fail-closed while permitting additive regression tests scoped to the target directory.
4. **Bounded Headless Tirion Repair (`src/tirion-runner.ts`, `src/win-process-tree.ts`)**
   - Performs atomic SQLite WAL prelaunch spend reservation (`BEGIN IMMEDIATE`) before every worker launch and enforces `TIRION_SESSION_COST_CAP_USD`, `--max-model-requests`, `--timeout`, `--shell-sandbox required`, and `--prompt-permission-mode fail-on-ask`.
   - Tracks all child processes in `ProcessTreeRegistry` with Windows `taskkill.exe /PID /T /F` and POSIX process-group cleanup.
   - Fixture driver (`deterministic_test_patch`) is gated to `VITEST === 'true'` unit tests only.
5. **Differential Replay, Controller-Only GitHub Draft PR Reconciliation & Candidate SHA-Bound Sonar Gate (`src/verifier.ts`, `src/github-publisher.ts`, `src/sonar-gate.ts`)**
   - Replays frozen independent evidence on clean detached checkouts of `baseCommit` (proving reproduction) and `headCommit` (proving fix + zero regression on protected public tests and additive tests).
   - Controller-only GitHub publisher enforces an explicit fork allowlist (`solnikhil/umami`), blocks upstream (`umami-software/umami`), audits the committed diff against secret/private-file leaks, pushes without `--force`, and reconciles open PRs by head branch so retries/resumes never create duplicate PRs.
   - Evaluates candidate SHA-bound SonarCloud PR analysis (`/api/project_pull_requests/list`, `/api/qualitygates/project_status`, `/api/issues/search`) verifying exact `analyzedCommitSha === headCommit` and `newIssuesCount === 0`; unavailable, pending, failed, or unbound candidates strictly remain `draft`.
6. **Authoritative Omega Checkpoints, Commit-Bound Receipts & 9AM HTML Dashboard (`src/omega-checkpoints.ts`, `src/ledger-store.ts`, `src/receipt.ts`, `src/report-html.ts`, `src/report-server.ts`)**
   - Uses `@future-agi/omega-core` `SqliteDurableRunStore` as sole workflow authority with stale-run crash recovery (`recoverStale`), SQLite WAL spend/PR idempotency ledger, and exclusive OS-backed controller lock (`controller-lock.sqlite`).
   - Issues a canonical SHA-256 Commit-Bound Receipt (`baseCommit`, `headCommit`, `verifierVersion`) paired with a validated `OmegaEvidenceProofReceipt`.
   - Serves the loopback-only 9AM HTML report with live `POST /api/replay/:runId` verification.

## Usage

```powershell
# Typecheck and build
npm run typecheck
npm run build

# Run tests with V8 LCOV coverage and enforce >=80% threshold
npm run test:coverage
npm run check:coverage

# Live SonarCloud -> automatic minimization -> headless Tirion -> GitHub draft PR on solnikhil/umami
node dist/cli.js run --repo ..\umami-reference --state-dir .\.nightwatch-m2-live --run-id umami-sonar-1 `
  --source sonarcloud --sonar-host https://sonarcloud.io --sonar-project solnikhil_umami --sonar-branch master `
  --driver tirion --tirion-model claude-haiku-4-5-20251001 --max-budget-usd 1.5 --max-attempts 2 `
  --github-repo solnikhil/umami --github-base master --sonar-poll-attempts 15 --sonar-poll-interval-ms 8000

# Resume an interrupted or killed run from authoritative Omega checkpoints
node dist/cli.js resume --repo ..\umami-reference --state-dir .\.nightwatch-m2-live --run-id umami-sonar-1 `
  --source sonarcloud --sonar-project solnikhil_umami --github-repo solnikhil/umami

# Independently replay a stored commit-bound receipt from CLI or 9AM HTML dashboard
node dist/cli.js replay --state-dir .\.nightwatch-m2-live --run-id umami-sonar-1
node dist/cli.js serve --state-dir .\.nightwatch-m2-live --port 4319

# Run an unattended overnight shift with even spend pacing, quarantine, heartbeats & Morning Report export
node dist/cli.js shift --repo ..\umami-reference --state-dir .\.nightwatch-shift --duration 1h --budget-usd 3 `
  --per-session-cap-usd 0.35 --source sonarcloud --sonar-project solnikhil_umami --sonar-branch master `
  --github-repo solnikhil/umami --github-base master --tirion-model claude-haiku-4-5-20251001

# Preview Windows Task Scheduler registration (dry-run; remove -DryRun only when ready to register)
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\register-nightwatch-task.ps1 -DryRun -Duration 6h -BudgetUsd 3
```

## CI & SonarCloud Analysis

`.github/workflows/ci.yml` runs `typecheck`, `build`, `test:coverage`, and `check:coverage` (`>=80%` LCOV) on every push/PR to `main`, uploads `coverage/lcov.info`, runs `SonarSource/sonarqube-scan-action@v9` with `sonar-project.properties` (CI-based analysis; Automatic Analysis is disabled on `solnikhil_nightwatch-replay`), and verifies the resulting Compute Engine task, quality gate, coverage, open issues, and read-only security hotspots via `tools/verify-sonar-ci.mjs`.
