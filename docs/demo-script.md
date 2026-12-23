# Demo script, 2 minutes 45 seconds

Lead with the strongest proof. Every segment names the run it comes from, because the footage covers four different runs.

| Time | Show | Say |
| --- | --- | --- |
| 0:00–0:25 | [PR #6](https://github.com/solnikhil/umami/pull/6) diff, then its timings. Caption: "One-hour trial, 22 Dec" | "This line in Umami took 54 milliseconds on an 8,000-character input, and it gets up to four times slower each time the input doubles. Tirion's fix takes under a tenth of a millisecond. Public tests pass, and SonarQube passed this exact commit." |
| 0:25–0:45 | `npm run e2e` output: base fails, fix passes | "You don't have to trust me. Nightwatch replays the same input on the code before and after the fix." |
| 0:45–1:05 | One [build brief](tirion-briefs/16-recovery-deadline-report.md), its row in [the session list](tirion-build-sessions.md), one commit | "Tirion built the crew too. This is the brief, the session that ran it, and the commits it made." |
| 1:05–1:20 | Architecture diagram in the README | "Six Omega roles pass each finding along. Tirion writes the fix. A separate Verifier checks it from a clean checkout." |
| 1:20–1:55 | The live kill below, or the [rehearsal log](../runs/2026-12-23-rehearsal-3-mid-repair-kills/run-log.txt) at `resuming`. Caption: "Separate rehearsal" | "Now I kill it in the middle of a repair. It restarts, keeps the same deadline, picks that repair up again, and opens no duplicate PR." |
| 1:55–2:30 | Top of the [Morning Report](../runs/2026-12-23-omega-crew-shift-v3-corrected/morning-report.html). Caption: "6h 30m shift, 23 Dec" | "This is what I read in the morning. Six and a half hours, 73 cents, four pull requests, none ready. SonarQube passed all four. No test covered them, so they stay drafts. One of them could drop analytics events, and the report says don't approve it." |
| 2:30–2:45 | [Comparison](../runs/2026-12-23-plain-prompt-baseline/README.md) table | "On the same 17 issues, one plain prompt offered 17 patches, and two broke the code. The crew offered four, and none did. It also held back four good fixes, and we say so. You decide what ships." |

If you run long, cut the architecture segment.

## Commands

Run these from the repository root in PowerShell, after `npm ci` and `npm run build`.

The commands print temporary paths, which contain your Windows username. To keep it off screen, run this first in the same window:

```powershell
New-Item -ItemType Directory -Force C:\nw-demo | Out-Null
$env:TEMP = $env:TMP = 'C:\nw-demo'
function prompt { '> ' }
```

```powershell
# Replay two frozen bugs. No AI spend, no PRs.
npm run e2e -- --repo ..\umami-reference
```

```powershell
# Live kill. This can spend up to $1 of Tirion usage and publishes nothing.
$state = ".nightwatch-recording-$([guid]::NewGuid())"
node dist/cli.js recovery-proof run --kills 1 --repo ..\umami-reference --state-dir $state --duration 10m --budget-usd 1 --per-session-cap-usd 0.35 --publish local --lanes sonar --sonar-project solnikhil_umami --sonar-branch master --min-kill-delay-sec 60 --max-kill-delay-sec 90
```

The kill time is random, so check `recovery-proof-report.md` in the state folder before using the take. `interrupted_run_recovered` must say PASS, not NOT TESTED, and the run log must show a `fixer` line with `resuming`. If it doesn't, record again or use the rehearsal log.

## Before you record

- Close anything that shows account details, tokens or your home folder.
- Leave the Approve and Reject buttons alone.
- Say "recorded" for saved logs. Only the kill you perform on camera is live.
