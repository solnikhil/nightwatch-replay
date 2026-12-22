# Pull-the-Plug Recovery Proof Report

- **Verified At:** 2026-12-22T01:01:49.669Z
- **Mode:** `automated_taskkill`
- **Overall Verdict:** **PASS**
- **Shift ID:** `shift_20261222005531_a81334`
- **Killed Controller PID:** 29616 (taskkill)
- **Randomized Kill Delay:** 13.08s after active worker detected

## Invariant Checks

| Invariant | Result | Detail |
| --- | --- | --- |
| `no_duplicate_prs` | **PASS** | 0 duplicate PRs (3 unique ledger candidates, 0 open GitHub PRs checked). |
| `no_double_charged_reservations` | **PASS** | All 3 spend reservations unique; 0 pre-kill unsettled reservation(s) preserved; committed $0.1432 <= $0.75 cap. |
| `no_orphan_processes` | **PASS** | 0 surviving Tirion processes after kill and after recovery; 0 unreleased worker leases. |
| `shift_deadline_preserved` | **PASS** | Shift shift_20261222005531_a81334 resumed (0 -> 1) keeping startedAt=2026-12-22T00:55:31.857Z and deadlineAt=2026-12-22T01:03:31.857Z. |
| `interrupted_run_recovered` | **PASS** | Recovered 1 interrupted Omega run(s) via recovered_stale checkpoint: crew-s7767-format-parsetime-bf6b5650. |

## Snapshot Timeline

- **Pre-Kill (2026-12-22T00:55:50.109Z):** shift status=`running`, Omega runs=1 (running=1), unsettled reservations=0, active worker leases=0, live process tree=2 process(es).
- **Post-Kill (2026-12-22T00:55:54.052Z):** surviving Tirion PIDs=0, Omega running=1, unsettled reservations=0.
- **Post-Recovery (2026-12-22T01:01:48.524Z):** shift status=`completed`, resumeCount=1, ledger PR candidates=3, reservations=3, surviving Tirion PIDs=0, open worker leases=0.
