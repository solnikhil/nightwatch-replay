# Demo script, 2 minutes 50 seconds

Lead with the strongest proof. Every segment names the run it comes from, because the footage covers several different runs. The rules ask for Tirion, the agents running and the pull-the-plug test, so keep those three segments whatever else you cut.

| Time | Show | Say |
| --- | --- | --- |
| 0:00–0:20 | [PR #6](https://github.com/solnikhil/umami/pull/6): the diff, then the timings in its description. Caption: "One-hour trial, 22 Dec" | "This line in Umami took 54 milliseconds on an 8,000-character input. Tirion's fix takes two thousandths of a millisecond. Public tests pass, and SonarQube passed this exact commit." |
| 0:20–0:35 | `npm run e2e` output: base fails, fix passes | "You don't have to trust me. Nightwatch replays the same input on the code before and after the fix." |
| 0:35–1:05 | **Tirion running.** Start the session below, cut to its finished edit, then show [the build session list](tirion-build-sessions.md). Caption the cut "sped up" | "This is Tirion fixing a real SonarQube issue. The crew runs it the same way, without a person watching. Tirion built the crew too: these are the sessions, and the commits they made." |
| 1:05–1:15 | Architecture diagram in the README | "Six Omega roles pass each finding along. Tirion writes the fix. A separate Verifier checks it from a clean checkout." |
| 1:15–1:55 | **Agents running, then the plug pulled.** The live kill below, or the [rehearsal log](../runs/2026-12-23-rehearsal-3-mid-repair-kills/run-log.txt) at `resuming`. Caption: "Separate rehearsal" | "Now I kill it in the middle of a repair. It restarts, keeps the same deadline, and picks that repair up again." Over the rehearsal log only, add: "This interrupted repair went on to open a draft PR." |
| 1:55–2:30 | Top of the [Morning Report](../runs/2026-12-23-omega-crew-shift-v3-corrected/morning-report.html). Caption: "6h 30m shift, 23 Dec" | "This is the report at the end of the shift. Six and a half hours, 73 cents, four pull requests, none ready. SonarQube passed all four. No test covered them, so they stay drafts. A later audit found that one could drop analytics events, so the report now says don't approve it." |
| 2:30–2:50 | [Comparison](../runs/2026-12-23-plain-prompt-baseline/README.md) table | "On the same 17 issues, one plain prompt offered 17 patches, and two broke the code. The crew offered four, and none broke the build. It also held back four good fixes, and we say so. You decide what ships." |

If you run long, cut the architecture segment first.

For PR #6, film the timings in its description. The later re-check ran on a busier machine, so its "before" numbers are higher.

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
# Tirion on a real SonarQube issue, in a throwaway copy of Umami. Expect about $0.05 of usage.
git clone -q ..\umami-reference ..\tirion-demo
$env:TIRION_BUILD_PROVIDER_PROFILE = 'claude_code'
tirion -C ..\tirion-demo --build-base-model claude-haiku-4-5-20251001 --mode build --access workspace --shell-sandbox required --allow-tool 'read_*' --allow-tool '*edit*' --allow-tool 'apply_*' --allow-tool 'grep*' --deny-tool 'shell*' --no-subagents --ephemeral --max-model-requests 12 --timeout 120 --prompt-permission-mode fail-on-ask --prompt "Fix this SonarQube issue. Rule: typescript:S7773. Message: Prefer Number.parseFloat over parseFloat. File: src/lib/prisma.ts. Line: 502."
git -C ..\tirion-demo diff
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
- Rehearse the Tirion and live-kill commands once before the real take.
- Say "recorded" for saved logs. Only the Tirion session and the kill you perform on camera are live.
