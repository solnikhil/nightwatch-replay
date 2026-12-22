# Unattended 1-Hour Trial — Crash & Resume Timeline (`trial-20261222-1h`)

## Trial Configuration

- **Shift ID:** `shift_20261221215915_dfc65d`
- **Target Fork:** `solnikhil/umami` (base `master`, baseline commit `71b7be542490e6b7b342e4cf6873af592fbc1833`)
- **State Dir (gitignored raw logs):** `.nightwatch-trial-20261222-1h/`
- **Planned Duration:** `1h` (`2026-12-21T21:59:15.554Z` → `2026-12-21T22:59:15.554Z`)
- **Hard Budget Cap:** `$3.00` total (`$0.35` per-session `TIRION_SESSION_COST_CAP_USD`, even pacing)
- **Driver / Model:** real headless `tirion` (`claude-haiku-4-5-20251001`, `--shell-sandbox required`, `--prompt-permission-mode fail-on-ask`)

## Crash & Resume Timeline (UTC)

| Timestamp (UTC) | Event | Verification / Observed State |
| --- | --- | --- |
| `2026-12-21T21:59:05.940Z` | Run 1 launched (`PID=6920`) | Fresh state dir `.nightwatch-trial-20261222-1h/` |
| `2026-12-21T21:59:15.561Z` | `shift_started` | `shiftId=shift_20261221215915_dfc65d`, `deadlineAt=2026-12-21T22:59:15.554Z` |
| `2026-12-21T21:59:18.482Z` | `pr_reused_existing` | Matched existing Draft PR #1 (`nightwatch/umami-sonar-s7767-m2`, head `99498970a9615b66c5d9fa97e42b62176534a655`); skipped without modifying or duplicating ($0.00 spent) |
| `2026-12-21T21:59:18Z` – `22:10:56Z` | 4 tasks verified & published | Draft PRs #2, #3, #4, #5 created on distinct `nightwatch/crew-*` branches; all 4 passed SonarCloud PR gate |
| `2026-12-21T22:12:58.075Z` | `task_backoff` | `crew-s8786-params-parsepropertyfilters-14c3acf5` failed attempt 1 evidence check; entered 15s backoff (`nextEligibleAt=22:13:13.074Z`) |
| `2026-12-21T22:12:58.486Z` | `task_started` | `crew-s8786-share-excludesharefilterpa-74947e63` started (`src/lib/share.ts#excludeShareFilterParam`) |
| `2026-12-21T22:13:16.976Z` | Prelaunch reservation + worker lease | Reserved `$0.35` (`res_21d829d09a254cc9`, `status=reserved`) and spawned Tirion (`PID=31120`) |
| **`2026-12-21T22:13:45.747Z`** | **REAL OS KILL (`taskkill /PID 6920 /T /F`)** | Terminated controller `PID=6920` and its entire child tree (`PID=31120`, `2192`, `15368`, `10244`, `13804`, `10328`) |
| `2026-12-21T22:13:48.135Z` | Post-kill inspection | `shift_runs.status=running`; Omega run `crew-s8786-share-excludesharefilterpa-74947e63` remained `running` at checkpoint `stage:worktree_prepared`; `res_21d829d09a254cc9` remained `reserved` (`$0.35`, `settled_usd=null`); stale lease `PID=31120` recorded; **0 surviving Run-1 Tirion processes** |
| **`2026-12-21T22:14:05.779Z`** | **Run 2 restarted (`PID=14768`)** | Same command and state directory |
| `2026-12-21T22:14:15.487Z` | `shift_resumed` | Resumed `shift_20261221215915_dfc65d` (`resumeCount=1`), preserved original `startedAt` and `deadlineAt`, reconciled stale worker lease `PID=31120` |
| `2026-12-21T22:14:16.363Z` | `omega_run_resume_start` | Recovered interrupted Omega run `durable_run_f43d83da-b291-49bd-818b-2c8b2177c3aa` from `stage:worktree_prepared` (`recovered_stale:...`), kept attempt 1's unsettled `$0.35` reservation intact, and launched attempt 2 (`PID=24748`) |
| `2026-12-21T22:16:25.425Z` | `omega_run_resume_succeeded` | Resumed task verified & published Draft PR #6 (`https://github.com/solnikhil/umami/pull/6`, `sonarStatus=passed`); zero duplicate PRs, zero double-charged reservations |
| `2026-12-21T22:16:28Z` – `22:59:06Z` | Continued unattended | Retried backed-off `parsePropertyFilters` → PR #7 (`sonarStatus=passed`); retried backed-off `useFilters` → PR #14 (`sonarStatus=passed`); quarantined 3 non-reproducible candidates (`prisma.ts#parseFilters`, `http.ts#trimSlashes`, `stdio.ts#trimSlashes`); verified PRs #8–#17 (all draft, all `sonarStatus=passed`) |
| `2026-12-21T22:59:06.015Z` | `shift_window_ending` | Stopped launching new work cleanly with 10s left (< 60s minimum launch window) |
| `2026-12-21T22:59:09.646Z` | `shift_finished` | Exported Morning Report HTML & JSON, emitted final heartbeat (#257), released controller lock; **0 orphan Tirion processes**, **0 open worker leases** |

## Post-Trial Integrity Checks

- **Actual Duration:** `59m 50.5s` (`21:59:15.554Z` → `22:59:06.015Z`; process exited `22:59:09.738Z`)
- **Spend vs $3.00 Cap:** `$1.083533` settled across 21 attempts + `$0.350000` preserved unsettled crash reservation (`res_21d829d09a254cc9`) = **`$1.433533` committed** (`$1.566467` remaining under `$3.00` cap)
- **PR Deduplication Check:** 17 open draft PRs on `solnikhil/umami` total: PR #1 untouched (`nightwatch/umami-sonar-s7767-m2`, head `99498970a9615b66c5d9fa97e42b62176534a655`), PRs #2–#17 on 16 distinct `nightwatch/crew-*` branches, 0 duplicates, 0 ready/merged PRs
- **Orphan-Process Check:** `0` running `tirion` processes (`Win32_Process`), `0` unreleased `active_worker_leases`
- **Reference Checkout Check:** `../umami-reference` clean at `71b7be542490e6b7b342e4cf6873af592fbc1833`
- **Secret Scan Check:** `0` tokens, auth headers, private keys, or `.env` values found across all committed evidence files
