# Nightwatch Replay | Night Shift submission kit

[Event](https://www.wemakedevs.org/hackathons/nightshift) · [Rules](https://www.wemakedevs.org/hackathons/nightshift/rules) · [Repository](https://github.com/solnikhil/nightwatch-replay) · [SonarQube Cloud gate](https://sonarcloud.io/dashboard?id=solnikhil_nightwatch-replay&branch=main)

## Project description

Would you merge a fix a bot wrote while you slept? Nightwatch Replay gives you the evidence to decide.

An Omega crew of six roles picks up SonarQube findings in a real codebase and hands each fix to Tirion. A separate Verifier checks the commit from a clean checkout, and SonarQube has to pass that exact commit. When a bug can be reproduced, you can replay the same input before and after the fix. When it can't, the report says so and the PR stays a draft. The crew never merges.

On 23 December it ran unattended for 6h 30m on Windows and survived two forced process kills. It spent an estimated $0.73 on repairs and left four draft PRs. It marked none of them ready to approve, because no public test covered them.

## Claims and their limits

| Say | Evidence | Do not say |
| --- | --- | --- |
| Tirion's fixes made five slow regular expressions fast: 54 to 125 ms down to under 0.1 ms on 8,000 characters. PR 6 alone went from 54 ms to 0.002 ms. | [Measurements](evidence/trial-20261222-1h/CORRECTION.md) · [re-check](evidence/regex-repairs/recheck-output.txt) · PRs [2](https://github.com/solnikhil/umami/pull/2), [4](https://github.com/solnikhil/umami/pull/4), [5](https://github.com/solnikhil/umami/pull/5), [6](https://github.com/solnikhil/umami/pull/6), [7](https://github.com/solnikhil/umami/pull/7) | That the 6.5-hour shift made them. They came from the one-hour trial on 22 December, before the current crew, and were verified afterwards. |
| The crew ran unattended for 6h 30m and kept its deadline through two kills. | [Run log](../runs/night-shift.log) | That either kill interrupted a repair. |
| In a separate rehearsal, two kills interrupted live repairs and the crew picked both up again. | [Recovery proof](../runs/2026-12-23-rehearsal-3-mid-repair-kills/recovery-proof-report.md) | That the interrupted Tirion session continued. It started over. Also not "no duplicate PRs": duplicates are checked by SonarQube issue, and two PRs from that run contain the same patch. |
| SonarQube passed all four drafts and the crew still held them back. | PRs [50](https://github.com/solnikhil/umami/pull/50), [51](https://github.com/solnikhil/umami/pull/51), [52](https://github.com/solnikhil/umami/pull/52), [53](https://github.com/solnikhil/umami/pull/53) | That the four are good fixes. PR 50 should not be approved. |
| On the same 17 findings, a plain prompt offered 17 patches and two broke the build or types. The crew offered four and none broke the build. | [Comparison](../runs/2026-12-23-plain-prompt-baseline/README.md) | That the crew fixes more than a plain prompt. It does not. |

## Feedback form

**Tirion.** We used Tirion to build the crew and to edit Umami in isolated worktrees. Headless JSON output, request limits and the session cost cap made unattended use practical. Three of our 13 repair sessions stopped at the 12-request limit, one of them after it had already edited the file. Tirion reported that clearly, but a caller still has to work out whether the partial edit is usable. We also passed tool patterns that matched nothing and only noticed from warnings in the log. We would like a preflight command that checks tool patterns, and a structured field that separates partial edits from finished work.

**Omega.** The mailbox and task journal let the crew pick up interrupted work after its process tree was killed. The hard part was proving what a kill had interrupted. Our first reports called a kill "between tasks" because the work it hit was outside the journal. A built-in recovery timeline that links heartbeats, claims, retries and outside actions would have caught that. So would a warning for long steps that run outside a durable task.

## Recording plan

Follow the [demo script](demo-script.md).

## Social posts

Tag Sonar, Future AGI and WeMakeDevs with the account picker. Attach the repository link and a short clip.

**X**

I let an AI crew fix code while I was away. 6½ hours, two forced crashes, about $0.73 in AI usage.

SonarQube passed all four of its PRs. It approved none of them, because no test covered the change.

A later audit found a real problem in one. That's why it doesn't merge.

**LinkedIn**

What should an overnight coding agent do when its patch passes static analysis but no test covers it?

Mine leaves it as a draft and tells me why.

I built Nightwatch Replay for the WeMakeDevs Night Shift hackathon. Omega ran the crew for 6½ hours on Windows, through two forced process kills. Tirion wrote the fixes. SonarQube passed all four pull requests, and the crew still marked none of them ready.

It was right to. A later AI-assisted audit found that one could stop analytics events from being sent if an earlier one failed.

I also compared the crew with a single plain prompt on the same 17 issues and published the result, including where the plain prompt did better.

## Checklist, 23 December 2026

- [x] Private paths removed from current files and from branch history. The repository is public.
- [x] Run log, Morning Report and recovery evidence are under `runs/`.
- [x] `main` passes CI and the SonarQube gate. Check again after any further merge.
- [ ] Demo recorded, under three minutes, and it plays without signing in.
- [ ] Repository, SonarQube link, video and tool feedback submitted on the event page.
- [ ] Confirmation saved before 23:59 IST. If time is short, skip the social posts.
