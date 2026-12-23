# Night Shift evidence

Start with the [Morning Report](2026-12-23-omega-crew-shift-v3-corrected/morning-report.html) (download it to view) or its [text summary](2026-12-23-omega-crew-shift-v3-corrected/summary.md).

| What | Where |
| --- | --- |
| 6h 30m unattended shift, 23 Dec 2026, 09:57 to 16:27 IST | [Run log](night-shift.log) · [Morning Report](2026-12-23-omega-crew-shift-v3-corrected/morning-report.html) · [Recovery proof](2026-12-23-omega-crew-shift-v3-corrected/recovery-proof-report.md) |
| Kills that interrupted live repairs (separate 30-minute rehearsal) | [Recovery proof](2026-12-23-rehearsal-3-mid-repair-kills/recovery-proof-report.md) · [Run log](2026-12-23-rehearsal-3-mid-repair-kills/run-log.txt) |
| Bug replayed before and after a fix (separate demo, repair from 21 Dec) | [Result](2026-12-23-behavioral-replay-demo/replay-verification.json) · [Report](2026-12-23-behavioral-replay-demo/morning-report.html) |
| Crew versus one plain Tirion prompt | [Comparison](2026-12-23-plain-prompt-baseline/README.md) |

`night-shift.log` is a copy of the log in the corrected export.

## What the two kills in the long shift hit

1. **10:30 IST:** a scheduled Scout scan. Its mailbox delivery was still in flight and finished after the restart.
2. **11:34 IST:** a Watcher drift check, which was started again after the restart.

Neither kill hit a Tirion repair. In the rehearsal, both did: each cut off a Fixer step that the restarted crew picked up again. The interrupted Tirion session itself starts over, and its reserved cost stays charged. The repair hit by the second kill went on to open [PR 34](https://github.com/solnikhil/umami/pull/34) as a draft. That shows recovery, not a good fix: PR 34 has the same flaw as PR 50.

The recovery proof's "0 duplicate PRs" means no finding got two PRs. It does not compare patches: PRs 34 and 36, for different findings, are identical.

## What was corrected

The shift ran on `98c26db`. Its [original export](2026-12-23-omega-crew-shift-v3-original/summary.md) is kept unchanged. The corrected export is rebuilt from the same recorded state and adds no repair or test result.

- The original showed the 39m 47s repair window as the whole shift, left out both restarts, and showed SonarQube results from before the PRs were analysed.
- A first correction still called the second kill "between tasks" and gave it the time the shift ended. The run log shows otherwise, so the report now reads the log.
- Four repairs were labelled "not reproduced". The real cause was ours: the public tests could not load a generated Prisma file in the clean checkout. The comparison above tests those four patches again with the file present.
- [Review notes](2026-12-23-omega-crew-shift-v3-corrected/review-notes.json) were written after the shift and are marked that way in the report.

## Commit IDs

On 23 December, after the shift, we rewrote this repository's history to remove local folder paths. Nothing else in it changed. The commit IDs in these documents are the new ones, so IDs seen elsewhere from before then no longer match.

## Runs that failed first

These led to the fixes the final shift ran on. Their state is not published.

| Run | Started (UTC) | Recovery proof | Why |
| --- | --- | --- | --- |
| Rehearsal 1 | 22 Dec, 18:23 | FAIL | Work interrupted by both kills was still marked as running. |
| Rehearsal 2 | 22 Dec, 19:12 | FAIL | One repair attempt was charged twice, which took spend past the $1.50 cap. |
| Rehearsal 3 | 22 Dec, 22:51 | PASS | Published above. |
| Long shift, attempt 1 | 23 Dec, 00:23 | FAIL | One of two planned kills ran, and three items stayed marked as running. |
| Long shift, attempt 2 | 23 Dec, 02:44 | FAIL | No planned kill ran. |
| Long shift, attempt 3 | 23 Dec, 04:27 | PASS | The published 6h 30m shift. |
