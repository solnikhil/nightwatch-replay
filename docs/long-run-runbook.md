# Nightwatch Replay — Approved 6-Hour Unattended Shift Runbook (Windows, No Docker)

> **Status:** Approved by Nikhil (**6h**, **`$8.00` total hard cap**, **`$0.35` per session**, **`--publish github`** draft PRs only, automatic random process-tree kill via **`recovery-proof run`**). **Prepared and preflight-verified — do NOT start until Astra reviews and launches.**

---

## 1. Approved Configuration & Work-Lane Queue Capacity

### Approved Shift Parameters
- **Duration:** `6h`
- **Total Hard Budget Cap:** `$8.00` (enforced atomically via SQLite WAL prelaunch reservations; unsettled crash reservations stay counted against cap)
- **Per-Session Cap (`TIRION_SESSION_COST_CAP_USD`):** `$0.35`
- **Publish Mode:** `--publish github --github-repo solnikhil/umami --github-base master` (draft PRs only; reuses existing open PRs via `gh pr list --head`; never merges, closes, or promotes)
- **Work Lanes (`--lanes sonar,lane-a,lane-b --lane-schedule interleaved`):**
  1. **Sonar Public-Test Lane (`sonar_public_test`):** 27 eligible open SonarCloud candidates total (17 already have open draft PRs `#1`–`#17` reused at `$0.00` spend, 3 previously quarantined, ~7 remaining).
  2. **Lane A (`lane_a_additive_test`):** **21 new candidates** ranked from SonarCloud `missing_public_test` issues (10 standalone non-UI/non-DB TypeScript modules ranked first, plus 11 UI/DB-coupled modules). Isolated additive test authoring counts toward the `$8.00` shift cap; pre-freeze validation enforces no source-text reading, passing negative control, base assertion failure, and V8 flagged-line coverage before freezing outside the worktree. Diff policy: **production <= 150 lines; additive regression test lines counted separately (<= 300 lines)**.
  3. **Lane B (`lane_b_flaky_test`):** **6 default Umami suites** (`src/tracker/index.test.ts`, `src/tracker/popstate.test.ts`, `src/tracker/popstate-hash.test.ts`, `src/lib/date.test.ts`, `src/lib/two-factor/rate-limit.test.ts`, `src/lib/two-factor/totp.test.ts`) rerun `N=20` times each under `TZ=UTC` + timezone variants + shuffle-seed order checks. Existing test files are NEVER modified; test-file root causes emit diagnosis-only (`rerun_statistics`, no code PR), while source/setup root causes may be repaired and verified by `M=20` candidate reruns with `0` failures.
- **Pull-the-Plug Durability:** Launched via `node dist/cli.js recovery-proof run` so one cryptographically randomized `taskkill /T /F` + clean resume + 5-invariant proof executes automatically during the shift.

### Observed Baseline from the 1-Hour Live Trial (`trial-20261222-1h`)
- **Measured duration:** `59m 50.5s` (`21:59:15Z -> 22:59:06Z`, including 1 real `taskkill /T /F` crash + restart).
- **Settled Tirion spend:** **`$1.0835`** across 21 attempts (~`$0.0516`/attempt with `claude-haiku-4-5-20251001`).
- **Committed spend including unsettled crash reservation:** `$1.4335`.
- **Queue vs 6h capacity:** Combining ~7 remaining Sonar public-test candidates + 21 Lane A candidates (each requiring authoring + validation + repair) + 6 Lane B suites (120+ isolated Vitest reruns plus TZ/order checks) provides **~34 active work items** (~3–6 hours of real wall-clock work under even spend pacing, comfortably inside the `$8.00` hard cap).

---

## 2. Pre-Flight Verification (Always Run First)

Run `preflight` against a **fresh** state directory before starting the shift. `preflight` is strictly read-only: it never spends Tirion budget, never creates PRs, and **never modifies Windows power settings**.

```powershell
Set-Location 'C:\Users\Nikhil\.t3\scratch\2026-12-21-we-want-an-independent-multi-a5baaa85\nightwatch-replay'

# Ensure latest build is compiled
npm run build

# Run preflight (adjust --duration and --budget-usd to your approved values)
node dist/cli.js preflight `
  --repo ..\umami-reference `
  --state-dir .\.nightwatch-overnight-20261222 `
  --duration 6h `
  --budget-usd 8 `
  --per-session-cap-usd 0.35 `
  --publish github `
  --github-repo solnikhil/umami
```

Verify:
- `Overall: READY (fail=0)`.
- Check the `[WARN] Windows Sleep & Power Settings (Read-Only)` section:
  - Confirm the laptop/desktop stays **plugged into AC power** for the entire overnight shift (on this machine, AC sleep/hibernate are `Never`, while DC/battery sleep is `5 min` and DC hibernate is `180 min`).
  - If you want to verify AC sleep or disable lid-close sleep, do so manually in Windows Settings (`System -> Power & battery`). Nightwatch will never alter OS power settings automatically.
- Confirm `0 running tirion.exe processes`, clean `../umami-reference` baseline, and fresh state directory.

---

## 3. Exact Approved 6-Hour Launch Command (With Automated Random Kill & Resume)

> **Do NOT run until Astra gives the go-ahead.** Run `preflight` (Section 2) against the exact same fresh `--state-dir` first.

```powershell
Set-Location 'C:\Users\Nikhil\.t3\scratch\2026-12-21-we-want-an-independent-multi-a5baaa85\nightwatch-replay'

$stateDir = '.\.nightwatch-overnight-20261222'
node dist/cli.js recovery-proof run `
  --repo ..\umami-reference `
  --state-dir $stateDir `
  --duration 6h `
  --budget-usd 8 `
  --per-session-cap-usd 0.35 `
  --publish github `
  --source sonarcloud `
  --sonar-project solnikhil_umami `
  --sonar-branch master `
  --github-repo solnikhil/umami `
  --github-base master `
  --lanes sonar,lane-a,lane-b `
  --lane-schedule interleaved `
  --flaky-runs 20 `
  --flaky-candidate-runs 20 `
  --tirion-model claude-haiku-4-5-20251001 `
  --sonar-poll-attempts 10 `
  --sonar-poll-interval-ms 12000 `
  --min-kill-delay-sec 15 `
  --max-kill-delay-sec 60
```

> **Dry/Local-only alternative (zero GitHub pushes or PRs):** replace `--publish github --github-repo solnikhil/umami` with `--publish local`.
> **Operator-driven real machine reboot test:** see [`docs/reboot-test.md`](./reboot-test.md) for the step-by-step Windows Task Scheduler + reboot + `recovery-proof verify` procedure.

### Optional Windows Task Scheduler Setup (Requires Explicit Nikhil Approval)

The scheduled-task script is **NOT** registered by default. Preview first with `-DryRun`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\register-nightwatch-task.ps1 `
  -DryRun `
  -RepoPath ..\umami-reference `
  -StateDir .\.nightwatch-overnight-20261222 `
  -Duration 6h `
  -BudgetUsd 8 `
  -PerSessionCapUsd 0.35 `
  -Lanes 'sonar,lane-a,lane-b' `
  -StartTime 01:00
```

Only remove `-DryRun` if you explicitly want Windows Task Scheduler to launch or restart the shift automatically. To remove it afterwards:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\register-nightwatch-task.ps1 -Unregister
```

---

## 4. Pull-the-Plug Recovery Proof Procedures

Nightwatch provides two recovery-proof modes so you can prove crash/reboot durability honestly during the long run.

### Mode A: Automated Randomized Process-Tree Kill (`taskkill /T /F`) + Resume

Launches the shift, waits until an active worker reservation/Omega run is in flight, waits a cryptographically randomized delay (`crypto.randomInt`) inside `[min, max]`, snapshots state + process tree, kills the entire controller/worker tree with `taskkill /PID <pid> /T /F`, verifies `0` surviving Tirion processes, restarts the exact same shift command, and writes `recovery-proof-report.json` + `recovery-proof-report.md`:

```powershell
node dist/cli.js recovery-proof run `
  --repo ..\umami-reference `
  --state-dir .\.nightwatch-overnight-20261222 `
  --duration 6h `
  --budget-usd 8 `
  --per-session-cap-usd 0.35 `
  --publish github `
  --source sonarcloud `
  --sonar-project solnikhil_umami `
  --sonar-branch master `
  --github-repo solnikhil/umami `
  --github-base master `
  --tirion-model claude-haiku-4-5-20251001 `
  --min-kill-delay-sec 10 `
  --max-kill-delay-sec 45
```

### Mode B: Real Machine Reboot / Physical Power-Loss Proof (Operator-Driven)

1. While the shift is actively running a repair task, record the pre-power-loss snapshot:
   ```powershell
   node dist/cli.js recovery-proof snapshot `
     --state-dir .\.nightwatch-overnight-20261222 `
     --github-repo solnikhil/umami `
     --out .\.nightwatch-overnight-20261222\pre-reboot-snapshot.json
   ```
2. Perform the real machine reboot / power loss.
3. After Windows boots back up, resume the shift using the **exact same** `node dist/cli.js shift ...` command and `--state-dir` (or let the approved Task Scheduler task restart it).
4. Once the shift finishes (or after the interrupted task recovers and completes), verify all 5 recovery invariants:
   ```powershell
   node dist/cli.js recovery-proof verify `
     --state-dir .\.nightwatch-overnight-20261222 `
     --pre-snapshot .\.nightwatch-overnight-20261222\pre-reboot-snapshot.json `
     --github-repo solnikhil/umami `
     --mode manual_reboot `
     --out .\.nightwatch-overnight-20261222\recovery-proof-report.json `
     --md-out .\.nightwatch-overnight-20261222\recovery-proof-report.md
   ```

The verifier asserts all 5 invariants fail-closed:
1. `no_duplicate_prs` — unique branches & `(findingId, baseCommit)` in ledger and open GitHub PRs.
2. `no_double_charged_reservations` — unique `(runId, attemptIndex)`, pre-kill unsettled reservation preserved, total committed spend <= budget cap.
3. `no_orphan_processes` — `0` surviving `tirion.exe` processes and `0` unreleased `active_worker_leases`.
4. `shift_deadline_preserved` — original `shiftId`, `startedAt`, and `deadlineAt` unchanged with `resumeCount >= 1`.
5. `interrupted_run_recovered` — interrupted Omega run has a `recovered_stale:` checkpoint and `0` runs remain stuck in `running`.

---

## 5. Logs, Live Monitoring & Graceful Stop

### Where Files Go (all inside `<stateDir>`, gitignored)
- `shift.log` — structured JSONL shift events (secret-redacted).
- `nightwatch-ledger.sqlite` — SQLite WAL ledger (`shift_runs`, `shift_heartbeats`, `spend_reservations`, `repair_attempts`, `pr_publications`, `commit_receipts`, `replay_history`, `task_states`, `active_worker_leases`, `human_decisions`).
- `omega-durable-runs.sqlite` & `omega-proof-receipts.sqlite` — authoritative Omega checkpoint and proof receipt stores.
- `evidence/<bundleId>/` — read-only frozen evidence bundles outside editable worktrees (`finding.json`, `minimization.json`, `repro.test.mjs`, `manifest.json`).
- `reports/morning-report.html` & `reports/morning-report.json` — auto-exported on shift exit.
- `raw-run-*.stdout.log` / `raw-run-*.stderr.log` — raw stdout/stderr when run via `recovery-proof run`.

### Monitoring While Running
```powershell
# Tail structured shift log
Get-Content .\.nightwatch-overnight-20261222\shift.log -Wait -Tail 20

# Inspect ledger & receipts (read-only)
node dist/cli.js inspect --state-dir .\.nightwatch-overnight-20261222

# Open live 9 AM dashboard on loopback (read-only unless you click Replay/Approve/Reject)
node dist/cli.js serve --state-dir .\.nightwatch-overnight-20261222 --port 4319
```

### Stopping Gracefully
- **Option 1 (Stop File — cleanest):** Create a `STOP` file in the state directory. The controller aborts any in-flight work cleanly, cleans up the process tree, exports the Morning Report, and exits with `stopped_by_user`:
  ```powershell
  Set-Content -Path .\.nightwatch-overnight-20261222\STOP -Value 'Operator requested graceful stop'
  ```
- **Option 2 (Terminal Signal):** Press `Ctrl+C` (`SIGINT`) once in the shift terminal and wait for cleanup & Morning Report export.

---

## 6. Post-Shift Evidence Collection & Secret Scan

After the shift finishes:

1. **Export final Morning Report (sanitized, no local absolute paths, secret-redacted):**
   ```powershell
   $outDir = 'docs\evidence\long-run-20261222'
   New-Item -ItemType Directory -Force -Path $outDir | Out-Null

   node dist/cli.js morning `
     --state-dir .\.nightwatch-overnight-20261222 `
     --out "$outDir\morning-report.html" `
     --json-out "$outDir\morning-report.json"
   ```
2. **Copy non-secret evidence logs & recovery proof:**
   - Copy `shift.log` -> `$outDir\shift-log.jsonl`
   - Copy `recovery-proof-report.json` & `recovery-proof-report.md` -> `$outDir\`
   - Record `gh pr list -R solnikhil/umami --state open --json number,url,isDraft,headRefName,headRefOid,title` -> `$outDir\open-prs.json`
3. **Verify zero orphan processes & clean baseline:**
   ```powershell
   tasklist /FI "IMAGENAME eq tirion.exe"
   git -C ..\umami-reference status --short
   ```
4. **Secret-scan before committing anything under `docs/evidence/`:**
   ```powershell
   Select-String -Path "$outDir\*" -Pattern 'ghp_|gho_|ghs_|github_pat_|squ_|sqp_|sk-ant-|sk-|npm_|Bearer\s+[A-Za-z0-9._-]{12,}|PRIVATE KEY'
   ```
   Confirm **0 matches** before staging or committing evidence files.
