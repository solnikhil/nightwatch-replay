# Nightwatch Replay — Real Machine Reboot Recovery Test (Operator Guide)

> **Important:** Nothing has been registered in Windows Task Scheduler on this machine. Run these steps only when you are ready to reboot your machine and test real power-loss / reboot auto-resume yourself.

---

## Prerequisites

1. Build the latest CLI and verify `preflight` passes (`Overall: READY (fail=0)`):
   ```powershell
   Set-Location 'C:\Users\Nikhil\.t3\scratch\2026-12-21-we-want-an-independent-multi-a5baaa85\nightwatch-replay'
   npm run build

   $stateDir = '.\.nightwatch-reboot-test'
   node dist/cli.js preflight `
     --repo ..\umami-reference `
     --state-dir $stateDir `
     --duration 6h `
     --budget-usd 8 `
     --per-session-cap-usd 0.35 `
     --publish github `
     --github-repo solnikhil/umami
   ```
2. Save and close any unrelated work before Step 4 (the real reboot).

---

## Step 1 — Preview & Register the Scheduled Task (With Your OK)

Preview first (`-DryRun` makes zero OS changes):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\register-nightwatch-task.ps1 `
  -DryRun `
  -RepoPath ..\umami-reference `
  -StateDir .\.nightwatch-reboot-test `
  -Duration 6h `
  -BudgetUsd 8 `
  -PerSessionCapUsd 0.35 `
  -Lanes 'sonar,lane-a,lane-b' `
  -AtLogOn
```

When you are satisfied with the printed arguments, remove `-DryRun` to register the task (using `-AtLogOn` so Windows automatically restarts and resumes the shift after reboot):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\register-nightwatch-task.ps1 `
  -RepoPath ..\umami-reference `
  -StateDir .\.nightwatch-reboot-test `
  -Duration 6h `
  -BudgetUsd 8 `
  -PerSessionCapUsd 0.35 `
  -Lanes 'sonar,lane-a,lane-b' `
  -AtLogOn
```

---

## Step 2 — Start the Shift & Wait for Active Work

Start the scheduled task once (or launch the shift command directly against the same `$stateDir`):

```powershell
Start-ScheduledTask -TaskName NightwatchReplayOvernightShift
```

Watch `shift.log` until an active task (`task_started`) is in flight:

```powershell
Get-Content .\.nightwatch-reboot-test\shift.log -Wait -Tail 20
```

---

## Step 3 — Capture the Pre-Reboot Recovery Snapshot

While the shift is mid-flight, open a second PowerShell window and capture the pre-reboot snapshot:

```powershell
Set-Location 'C:\Users\Nikhil\.t3\scratch\2026-12-21-we-want-an-independent-multi-a5baaa85\nightwatch-replay'

node dist/cli.js recovery-proof snapshot `
  --state-dir .\.nightwatch-reboot-test `
  --github-repo solnikhil/umami `
  --out .\.nightwatch-reboot-test\pre-reboot-snapshot.json
```

Confirm `pre-reboot-snapshot.json` shows `shiftRun.status: "running"` and at least one Omega run in `running` state (or an active spend reservation).

---

## Step 4 — Reboot the Machine

Perform a real Windows reboot (Start -> Restart, or `Restart-Computer`).

---

## Step 5 — Confirm Auto-Restart After Reboot

Log back into Windows and verify the scheduled task automatically resumed the **same** shift ID and original deadline:

```powershell
Set-Location 'C:\Users\Nikhil\.t3\scratch\2026-12-21-we-want-an-independent-multi-a5baaa85\nightwatch-replay'

Get-ScheduledTaskInfo -TaskName NightwatchReplayOvernightShift
Get-Content .\.nightwatch-reboot-test\shift.log -Tail 25
```

Look for:
- `event: "shift_resumed"` with `resumeCount: 1` and the **same** `shiftId` and `deadlineAt`
- `event: "omega_run_resume_start"` recovering the interrupted Omega run via `recovered_stale:`
- No duplicate draft PRs created on `solnikhil/umami`

---

## Step 6 — Run `recovery-proof verify`

Once the interrupted run finishes recovering (or after the shift stops cleanly via a `STOP` file: `Set-Content .\.nightwatch-reboot-test\STOP 'reboot test complete'`), verify all 5 pull-the-plug recovery invariants:

```powershell
node dist/cli.js recovery-proof verify `
  --state-dir .\.nightwatch-reboot-test `
  --pre-snapshot .\.nightwatch-reboot-test\pre-reboot-snapshot.json `
  --github-repo solnikhil/umami `
  --mode manual_reboot `
  --out .\.nightwatch-reboot-test\recovery-proof-report.json `
  --md-out .\.nightwatch-reboot-test\recovery-proof-report.md
```

Confirm `"passed": true` across all 5 invariants:
1. `no_duplicate_prs`
2. `no_double_charged_reservations`
3. `no_orphan_processes`
4. `shift_deadline_preserved`
5. `interrupted_run_recovered`

---

## Step 7 — Unregister the Scheduled Task Afterwards (Optional)

When you no longer want the scheduled task installed on this machine:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\register-nightwatch-task.ps1 -Unregister
```

Verify removal:

```powershell
Get-ScheduledTask -TaskName NightwatchReplayOvernightShift -ErrorAction SilentlyContinue
```
