# Nightwatch Replay | Night Shift submission kit

[Event and deliverables](https://www.wemakedevs.org/hackathons/nightshift) · [Rules](https://www.wemakedevs.org/hackathons/nightshift/rules) · [Repository](https://github.com/solnikhil/nightwatch-replay) · [Project gate](https://sonarcloud.io/dashboard?id=solnikhil_nightwatch-replay&branch=main)

## Project description

Would you trust a bot that says it fixed a bug while you slept? Nightwatch Replay gives you the evidence to decide. Omega coordinates an overnight crew on Windows. It maps SonarQube findings to Umami code, delegates bounded repairs to Tirion and checks the result independently. Where a bug can be reproduced, the reviewer can replay the same frozen input against both commits. Where only a static check is available, the report says so. A human decides what ships.

## Evidence to show

On December 23, 2026, shift `crew-20261223042758253` ran from 09:57:58 to 16:27:58 IST on `60efb48`. Its supervisor stopped the controller twice. The first restart recovered an interrupted Omega run. The second happened between jobs. The original deadline held, and the controller exited cleanly. Thirteen settled Tirion reservations totaled $0.725891 against an $8 ceiling. That figure covers recorded shift sessions only.

- Four distinct Umami drafts — [50](https://github.com/solnikhil/umami/pull/50), [51](https://github.com/solnikhil/umami/pull/51), [52](https://github.com/solnikhil/umami/pull/52), [53](https://github.com/solnikhil/umami/pull/53). Each had a passing Sonar analysis for its recorded head. All four used static checks. No public test files were selected for them. None qualified for approval.
- The Watcher completed 1,845 trials across 369 rounds. The tracker suite failed intermittently in three time zones. The date suite failed 100 of 100 Kolkata trials. Repeated failures in one environment warrant a timezone investigation.
- Show behavioral replay as a separate demonstration. Keep the original run log, the corrected report and the correction explanation together. Never present a regenerated view as the original output.

## Feedback form drafts

**Tirion.** We used Tirion to build the crew and to edit Umami in isolated worktrees. Headless output and request limits let us budget each session. One session edited the tracker but exhausted its 12 requests before completion. We also saw warnings for unmatched tool patterns. We would use a preflight command that validates tool patterns against the installed CLI and a structured distinction between partial edits and completed work.

**Omega.** The durable SQLite store allowed our supervisor to recover an interrupted job after a process-tree kill. A second kill between jobs showed why counting restarts alone is misleading. We had to reconcile external PRs and cost reservations and distinguish a stale run from a slow live worker. A built-in recovery timeline linking heartbeat, checkpoint, retry and external action IDs would make that easier to audit.

## Recording plan · 2 minutes 55 seconds

| Time | Capture |
| --- | --- |
| 0:00–0:12 | Open a draft. Ask what evidence would justify approving it. |
| 0:12–0:35 | Show a genuine Tirion build session, its brief, resulting diff and test. Hide account details. |
| 0:35–0:55 | Trace one finding through the Omega crew and the logged start of the shift. |
| 0:55–1:30 | Show the actual controller stop and restart, same run ID, recovered checkpoint and unchanged deadline. Label elapsed-time cuts. |
| 1:30–2:00 | Show the corrected report, spend, repeated timezone failure and why drafts remain blocked. |
| 2:00–2:30 | Switch to a separately labeled behavioral run. Replay the frozen input and compare baseline with candidate. |
| 2:30–2:55 | Match a draft head to its Sonar analysis. End on the human decision. |

After [setup](../README.md), run these from the repository root in PowerShell. Use a private copy of the shift state for the dashboard. Keep approval controls untouched.

```powershell
npm run e2e -- --repo ..\umami-reference
node dist/cli.js inspect --state-dir .\.nightwatch-crew-20261223-v3
node dist/cli.js serve --state-dir .\.nightwatch-crew-20261223-v3 --port 4319
```

For a fresh recovery recording, rehearse separately in an empty state directory. This command can spend Tirion credit and uses local publication only. A timed kill can land between jobs. Only claim interrupted work if the recovery report identifies a recovered run.

```powershell
$state = ".nightwatch-recording-$([guid]::NewGuid())"
node dist/cli.js recovery-proof run --kills 1 --repo ..\umami-reference --state-dir $state --duration 10m --budget-usd 1 --per-session-cap-usd 0.35 --publish local --lanes sonar --sonar-project solnikhil_umami --sonar-branch master --min-kill-delay-sec 60 --max-kill-delay-sec 90
```

## Optional social drafts

Use the platform account picker to tag Sonar, Future AGI and WeMakeDevs in **both** posts. Attach the public project link and a sanitized clip.

**X**

For the Night Shift hackathon I built Nightwatch Replay. Two automated stops, 6½ hours, four draft PRs. All four passed Sonar checks. None had public tests selected. The bot left all four for a human. That’s the part I trust.

**LinkedIn**

What should an overnight coding agent do when its patch passes static analysis but has no matching public tests?

I built Nightwatch Replay for the Night Shift hackathon. Omega ran the crew for 6½ hours on Windows. Tirion worked on real Umami findings. SonarQube passed four candidate commits, and the crew kept all four PRs in draft. The report explains what each check established and what I still need to review.

My favorite finding came from running the same tests repeatedly. The tracker failed intermittently in three time zones. The date suite failed every single time in Kolkata. Those two patterns call for different investigations.

## Submission checklist · December 23, 2026

- [ ] Review privacy across history and exports before making the project public. Verify anonymous access to the repo, project gate and video.
- [ ] Verify the final main SHA passes Sonar way. Include the reviewed run log under `runs/`, corrected Morning Report and recovery evidence. Check all links from a fresh checkout.
- [ ] Record the real flow, confirm playback under three minutes and add the video URL to the submission.
- [ ] Submit the repo, SonarQube link, video and completed tool feedback on the event project page. Add both post URLs only if entering the social category.
- [ ] Save confirmation before 23:59 IST. If time is tight, skip social posts first.
