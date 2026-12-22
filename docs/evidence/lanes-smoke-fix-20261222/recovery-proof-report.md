# Pull-the-Plug Recovery Proof Report

- **Verified At:** 2026-12-22T04:06:06.875Z
- **Mode:** `automated_taskkill`
- **Overall Verdict:** **PASS**
- **Shift ID:** `shift_20261222040130_dd4b2f`
- **Killed Controller PID:** 18252 (taskkill)
- **Randomized Kill Delay:** 9.24s

## Invariant Checks

| Invariant | Result | Detail |
| --- | --- | --- |
| `no_duplicate_prs` | **PASS** | 0 duplicate PRs (2 unique ledger candidates, 0 open GitHub PRs checked). |
| `no_double_charged_reservations` | **PASS** | All 4 spend reservations unique; 0 pre-kill unsettled reservation(s) preserved; committed $0.0040 <= $1.00 cap. |
| `no_orphan_processes` | **PASS** | 0 surviving Tirion processes after kill and after recovery; 0 unreleased worker leases. |
| `shift_deadline_preserved` | **PASS** | Shift shift_20261222040130_dd4b2f resumed (0 -> 1) keeping startedAt=2026-12-22T04:01:30.117Z and deadlineAt=2026-12-22T04:16:30.117Z. |
| `interrupted_run_recovered` | **PASS** | Recovered 1 interrupted Omega run(s) via recovered_stale checkpoint: crew-s7767-format-parsetime-bf6b5650. |

## Snapshot Timeline

- **Pre-Kill (2026-12-22T04:01:42.479Z):** shift status=`running`, Omega runs=1 (running=1), unsettled reservations=0, active worker leases=0, live process tree=5 process(es).
- **Post-Kill (2026-12-22T04:01:46.638Z):** surviving Tirion PIDs=0, Omega running=1, unsettled reservations=0.
- **Post-Recovery (2026-12-22T04:06:05.651Z):** shift status=`completed`, resumeCount=1, ledger PR candidates=2, reservations=4, surviving Tirion PIDs=0, open worker leases=0.
