# Pull-the-Plug Recovery Proof Report

- **Verified At:** 2026-12-23T10:58:02.979Z
- **Mode:** `automated_taskkill`
- **Overall Verdict:** **PASS**
- **Shift ID:** `crew-20261223042758253`
- **Killed Controller PID:** 21332 (taskkill)
- **Randomized Kill Delay:** 94.80 min (5688.0s)
- **Recovery wait bound:** 1200s per restart.
- **Kill Schedule:** 2/2 executed across window seconds-mode (planned: 31.87 min (1912.0s), 94.80 min (5688.0s))

## Invariant Checks

| Invariant | Result | Detail |
| --- | --- | --- |
| `no_duplicate_prs` | **PASS** | 0 duplicate PRs (4 unique ledger candidates, 53 open GitHub PRs checked). |
| `no_double_charged_reservations` | **PASS** | 13 distinct spend reservations (13 settled; 13 inner ledger settlements matched to crew envelopes); 0 pre-kill unsettled reservation(s) preserved; committed $0.725891 <= $8.00 cap. |
| `no_orphan_processes` | **PASS** | 0 surviving Tirion processes after kill and after recovery; 0 unreleased worker leases. |
| `shift_deadline_preserved` | **PASS** | Shift crew-20261223042758253 resumed (1 -> 2) keeping startedAt=2026-12-23T04:27:58.253Z and deadlineAt=2026-12-23T10:57:58.253Z. |
| `interrupted_run_recovered` | **PASS** | Tested in 1 of 2 kills; each kill's own row is below. |

## Multi-Kill Cycle Breakdown

### Kill Cycle #1 — **PASS** (PID 23936, taskkill, planned 31.87 min (1912.0s), elapsed 32.07 min (1924.0s))

| Invariant | Result | Detail |
| --- | --- | --- |
| `no_duplicate_prs` | **PASS** | 0 duplicate PRs (4 unique ledger candidates, 53 open GitHub PRs checked). |
| `no_double_charged_reservations` | **PASS** | 9 distinct spend reservations (9 settled; 9 inner ledger settlements matched to crew envelopes); 0 pre-kill unsettled reservation(s) preserved; committed $0.569462 <= $8.00 cap. |
| `no_orphan_processes` | **PASS** | 0 surviving Tirion processes after kill; all pre-kill worker leases released on resume (shift remains active for next scheduled kill). |
| `shift_deadline_preserved` | **PASS** | Shift crew-20261223042758253 resumed (0 -> 1) keeping startedAt=2026-12-23T04:27:58.253Z and deadlineAt=2026-12-23T10:57:58.253Z. |
| `interrupted_run_recovered` | **PASS** | 1 crew work item(s) in flight at the kill finished after the restart: mailbox:d-a4f2b4ed42b20ec25982453b. |

### Kill Cycle #2 — **PASS** (PID 21332, taskkill, planned 94.80 min (5688.0s), elapsed 96.21 min (5772.8s))

| Invariant | Result | Detail |
| --- | --- | --- |
| `no_duplicate_prs` | **PASS** | 0 duplicate PRs (4 unique ledger candidates, 53 open GitHub PRs checked). |
| `no_double_charged_reservations` | **PASS** | 13 distinct spend reservations (13 settled; 13 inner ledger settlements matched to crew envelopes); 0 pre-kill unsettled reservation(s) preserved; committed $0.725891 <= $8.00 cap. |
| `no_orphan_processes` | **PASS** | 0 surviving Tirion processes after kill and after recovery; 0 unreleased worker leases. |
| `shift_deadline_preserved` | **PASS** | Shift crew-20261223042758253 resumed (1 -> 2) keeping startedAt=2026-12-23T04:27:58.253Z and deadlineAt=2026-12-23T10:57:58.253Z. |
| `interrupted_run_recovered` | **NOT TESTED** | No journal step or mailbox delivery was in flight at the kill, so it did not test recovery of interrupted work. Watcher steps are not tracked here; the run log shows any it cut off. |


## Snapshot Timeline

- **Pre-Kill (2026-12-23T06:04:02.741Z):** shift status=`running`, Omega runs=119 (running=0), unsettled reservations=0, active worker leases=1, live process tree=5 process(es).
- **Post-Kill (2026-12-23T06:04:07.885Z):** surviving Tirion PIDs=0, Omega running=0, unsettled reservations=0.
- **Post-Recovery (2026-12-23T10:58:01.603Z):** shift status=`completed`, resumeCount=2, ledger PR candidates=4, distinct reservations=13 (13 settled, committed $0.725891), surviving Tirion PIDs=0, open worker leases=0.

## Provenance

- **Rebuilt From:** `nightwatch-crew-20261223-v3`
- **Original Verified At:** 2026-12-23T10:58:02.979Z
- **Source Shift ID:** `crew-20261223042758253`
- **Source Snapshots:** `post-kill-1-snapshot.json`, `post-kill-2-snapshot.json`, `post-kill-snapshot.json`, `post-recovery-1-snapshot.json`, `post-recovery-2-snapshot.json`, `pre-kill-1-snapshot.json`, `pre-kill-2-snapshot.json`, `pre-kill-snapshot.json`
- **Budget Log Breakdown:** 26 events (13 reserve + 13 settle = 13 distinct reservations, committed $0.725891)
- **Note:** Re-verified read-only from persisted shift snapshots and budget.jsonl without modifying the original state directory.
