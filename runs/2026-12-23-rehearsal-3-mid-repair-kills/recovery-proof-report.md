# Pull-the-Plug Recovery Proof Report

- **Verified At:** 2026-12-22T23:21:03.892Z
- **Mode:** `automated_taskkill`
- **Overall Verdict:** **PASS**
- **Shift ID:** `crew-20261222225100732`
- **Killed Controller PID:** 5860 (taskkill)
- **Randomized Kill Delay:** 7.54 min (452.2s)
- **Recovery wait bound:** 1200s per restart.
- **Kill Schedule:** 2/2 executed across window seconds-mode (planned: 3.21 min (192.4s), 7.54 min (452.2s))

## Invariant Checks

| Invariant | Result | Detail |
| --- | --- | --- |
| `no_duplicate_prs` | **PASS** | 0 duplicate PRs (3 unique ledger candidates, 36 open GitHub PRs checked). |
| `no_double_charged_reservations` | **PASS** | 9 distinct spend reservations (8 settled; 9 inner ledger settlements matched to crew envelopes); 1 pre-kill unsettled reservation(s) preserved; committed $0.954779 <= $1.50 cap. |
| `no_orphan_processes` | **PASS** | 0 surviving Tirion processes after kill and after recovery; 0 unreleased worker leases. |
| `shift_deadline_preserved` | **PASS** | Shift crew-20261222225100732 resumed (1 -> 2) keeping startedAt=2026-12-22T22:51:00.732Z and deadlineAt=2026-12-22T23:21:00.732Z. |
| `interrupted_run_recovered` | **PASS** | Tested in 2 of 2 kills; each kill's own row is below. |

## Multi-Kill Cycle Breakdown

### Kill Cycle #1 — **PASS** (PID 15444, taskkill, planned 3.21 min (192.4s), elapsed 3.41 min (204.3s))

| Invariant | Result | Detail |
| --- | --- | --- |
| `no_duplicate_prs` | **PASS** | 0 duplicate PRs (0 unique ledger candidates, 33 open GitHub PRs checked). |
| `no_double_charged_reservations` | **PASS** | 2 distinct spend reservations (2 settled; 2 inner ledger settlements matched to crew envelopes); 0 pre-kill unsettled reservation(s) preserved; committed $0.186673 <= $1.50 cap. |
| `no_orphan_processes` | **PASS** | 0 surviving Tirion processes after kill; all pre-kill worker leases released on resume (shift remains active for next scheduled kill). |
| `shift_deadline_preserved` | **PASS** | Shift crew-20261222225100732 resumed (0 -> 1) keeping startedAt=2026-12-22T22:51:00.732Z and deadlineAt=2026-12-22T23:21:00.732Z. |
| `interrupted_run_recovered` | **PASS** | 1 crew work item(s) in flight at the kill finished after the restart: mailbox:d-482bee69b4f867177eaac686. |

### Kill Cycle #2 — **PASS** (PID 5860, taskkill, planned 7.54 min (452.2s), elapsed 10.03 min (601.5s))

| Invariant | Result | Detail |
| --- | --- | --- |
| `no_duplicate_prs` | **PASS** | 0 duplicate PRs (3 unique ledger candidates, 36 open GitHub PRs checked). |
| `no_double_charged_reservations` | **PASS** | 9 distinct spend reservations (8 settled; 9 inner ledger settlements matched to crew envelopes); 1 pre-kill unsettled reservation(s) preserved; committed $0.954779 <= $1.50 cap. |
| `no_orphan_processes` | **PASS** | 0 surviving Tirion processes after kill and after recovery; 0 unreleased worker leases. |
| `shift_deadline_preserved` | **PASS** | Shift crew-20261222225100732 resumed (1 -> 2) keeping startedAt=2026-12-22T22:51:00.732Z and deadlineAt=2026-12-22T23:21:00.732Z. |
| `interrupted_run_recovered` | **PASS** | 1 crew work item(s) in flight at the kill finished after the restart: mailbox:d-c039d5d2bd36de3152d37e73. |


## Snapshot Timeline

- **Pre-Kill (2026-12-22T23:00:53.348Z):** shift status=`running`, Omega runs=62 (running=1), unsettled reservations=1, active worker leases=1, live process tree=8 process(es).
- **Post-Kill (2026-12-22T23:00:58.570Z):** surviving Tirion PIDs=0, Omega running=1, unsettled reservations=1.
- **Post-Recovery (2026-12-22T23:21:03.021Z):** shift status=`completed`, resumeCount=2, ledger PR candidates=3, distinct reservations=9 (8 settled, committed $0.954779), surviving Tirion PIDs=0, open worker leases=0.

## Provenance

- **Rebuilt From:** `nightwatch-rehearsal-3`
- **Original Verified At:** 2026-12-22T23:21:03.892Z
- **Source Shift ID:** `crew-20261222225100732`
- **Source Snapshots:** `post-kill-1-snapshot.json`, `post-kill-2-snapshot.json`, `post-kill-snapshot.json`, `post-recovery-1-snapshot.json`, `post-recovery-2-snapshot.json`, `pre-kill-1-snapshot.json`, `pre-kill-2-snapshot.json`, `pre-kill-snapshot.json`
- **Budget Log Breakdown:** 17 events (9 reserve + 8 settle = 9 distinct reservations, committed $0.954779)
- **Note:** Re-verified read-only from persisted shift snapshots and budget.jsonl without modifying the original state directory.
