# How Tirion built Nightwatch

Every row is one recorded headless Tirion session. The commits are the ones whose `git commit` output appears in that session's own transcript, so a blank cell means the session's work was committed outside it, or that it left nothing to commit. Failed sessions are listed too.

**36 session runs, 22 completed, 52 commits made inside them.**

The raw transcripts stay private because they contain local paths. Claude Code, Codex and Gemini also worked on this project; the [README](../README.md#ai-tools-used) says on what.

| Brief | Session | Model | Model steps | Result | Commits made in the session |
| --- | --- | --- | ---: | --- | --- |
| [01](tirion-briefs/01-drift-engine.md) | `sess_8f0ae4261b964a4b` | claude-sonnet-5-5 | 10 | failed |  |
| [01](tirion-briefs/01-drift-engine.md) | `sess_8f0ae4261b964a4b` | claude-sonnet-5-5 | 11 | failed |  |
| [01](tirion-briefs/01-drift-engine.md) | `sess_8f0ae4261b964a4b` | claude-sonnet-5-5 | 3 | failed |  |
| [01](tirion-briefs/01-drift-engine.md) | `sess_8f0ae4261b964a4b` | claude-sonnet-5-5 | 2 | failed |  |
| [02](tirion-briefs/02-drift-command.md) | `sess_aafcab6a19fb51ae` | claude-sonnet-5-5 | 5 | failed |  |
| [02](tirion-briefs/02-drift-command.md) | `sess_55be2238ead2a41b` | claude-sonnet-5-5 | 23 | completed | `c97db09` Drift lane: apply reviewed 1b fixes, correct executed expectations in carry-forward test |
| [02](tirion-briefs/02-drift-command.md) | `sess_98f1f2f66c4f3b0f` | claude-sonnet-5-5 | 27 | failed |  |
| [03](tirion-briefs/03-watch-shift.md) | `sess_e068aa2d20cb9230` | claude-sonnet-5-5 | 16 | completed |  |
| [03](tirion-briefs/03-watch-shift.md) | `sess_9f4b359bf738544c` | claude-sonnet-5-5 | 15 | failed |  |
| [03](tirion-briefs/03-watch-shift.md) | `sess_81b7d03f0cd9b31f` | claude-sonnet-5-5 | 87 | completed |  |
| [04](tirion-briefs/04-shift-log-fixes.md) | `sess_97232d0179e8768c` | claude-sonnet-5-5 | 13 | failed |  |
| [04](tirion-briefs/04-shift-log-fixes.md) | `sess_97232d0179e8768c` | claude-sonnet-5-5 | 16 | completed |  |
| [05](tirion-briefs/05-omega-crew-plan.md) | `sess_0758a924e439d91c` | claude-sonnet-5-5 | 9 | completed | `b0f8383` Add Omega crew rewrite plan |
| [06](tirion-briefs/06-crew-foundations.md) | `sess_3cdbc027b620b118` | claude-sonnet-5-5 | 12 | failed |  |
| [06](tirion-briefs/06-crew-foundations.md) | `sess_3cdbc027b620b118` | claude-sonnet-5-5 | 3 | failed |  |
| [06](tirion-briefs/06-crew-foundations.md) | `sess_3cdbc027b620b118` | claude-sonnet-5-5 | 85 | completed | `302acca` docs: resolve crew plan VERIFY items; allow committed run logs |
| [07](tirion-briefs/07-crew-roles.md) | `sess_55eb76822ad4789e` | claude-sonnet-5-6 | 59 | completed |  |
| [08](tirion-briefs/08-crew-watcher-reporter.md) | `sess_ff45757074fe2e6e` | claude-sonnet-5-6 | 30 | completed |  |
| [09](tirion-briefs/09-crew-finish.md) | `sess_eb623350205a9fdc` | claude-sonnet-5-6 | 8 | failed |  |
| [09](tirion-briefs/09-crew-finish.md) | `sess_468092173251b429` | gpt-6.2-sol | 115 | failed | `8377225` Recover from provider limits in Lane A worker results<br>`92014af` Use a new ledger ID for Lane A author retries<br>`e890cc3` Exercise real crew drift and flaky wiring offline<br>`15c3a98` Persist commit-bound Sonar evaluations and replay rechecks<br>`d8220bb` Preserve shift deadline and resume count across crashes<br>`24e1fad` Hold the controller lease before opening crew state<br>`c53416d` Take over dead controller leases without waiting<br>`65f8664` Persist crew time totals in every run<br>`33dc77a` Recover Watcher drift alarms from the ledger<br>`9814290` Cap Scout admissions across scheduled ticks |
| [09](tirion-briefs/09-crew-finish.md) | `sess_468092173251b429` | gpt-6.2-sol | 0 | failed |  |
| [09](tirion-briefs/09-crew-finish.md) | `sess_3f31bef67b5619df` | claude-sonnet-5-6 | 33 | completed |  |
| [10](tirion-briefs/10-crew-cutover.md) | `sess_c3fd1a73ba9be18c` | claude-sonnet-5-6 | 87 | completed |  |
| [11](tirion-briefs/11-step5-remove-legacy-core.md) | `sess_8bddf54e73d6f6f2` | claude-sonnet-5-6 | 81 | completed |  |
| [12](tirion-briefs/12-step5-docs-license.md) | `sess_dd00233fbc4a5978` | gpt-6.2-sol | 25 | completed | `bdaed70` Document the Omega Crew and current launch commands<br>`02f7f5c` Add MIT license and allow redacted run exports |
| [13](tirion-briefs/13-ci-linux-kill-tests.md) | `sess_3855c2bca81e2770` | gpt-6.2-sol | 14 | completed | `827aa13` Fix cross-platform crew process kill tests |
| [14](tirion-briefs/14-sonar-pr7-fixes.md) | `sess_23afe716c05157e3` | gpt-6.2-sol | 19 | completed | `bd22385` Constrain mailbox verifier to temp basenames |
| [15](tirion-briefs/15-flaky-starvation.md) | `sess_d28c78b6790ad7d8` | gpt-6.2-sol | 93 | completed | `c4c13b4` Cover flaky restart and deferred admissions<br>`d3a34c3` Log long crew steps and account for flaky time<br>`5c25c01` Bound Scout ticks to one Sonar read and one PR list<br>`6c69237` Rotate crew turns so scheduled ticks cannot starve work<br>`8b1ac01` Hand off each flaky suite and commit once for diagnosis<br>`d853bb5` Run flaky sampling in durable Watcher pieces<br>`b33bba6` Return Sonar findings without a flaky scan |
| [16](tirion-briefs/16-recovery-deadline-report.md) | `sess_ee59535526333468` | gpt-6.2-sol | 157 | completed | `c0e5220` Cover base-gate error cases before paid authoring and repair<br>`63c523c` Track requeued work through recovery and count nested spend once<br>`0ec5a78` Cancel upstream fetches and finalize time accounting on deadline<br>`e5bc225` Replay interrupted commits during Fixer grace without spending<br>`4495c17` Cover recovery-proof FAIL exit status in the CLI<br>`014abf6` Require reproduced base evidence before paid Fixer work<br>`6632b7d` Report unfinished jobs, spending, overruns and Watcher totals<br>`2795aaa` Abort deadline work and bound step cleanup<br>`496a2dd` Wait for interrupted work before judging recovery<br>`d7912ff` Resume orphaned crew claims before dispatching new work |
| [17](tirion-briefs/17-promise-bugs.md) | `sess_f3f1c34d4177f404` | gpt-6.2-sol | 77 | completed | `4e41059` Cover TypeScript bug checks and the fake-service crew job<br>`a2def39` Explain verified promise rejection and timing in PRs<br>`5fb5aa6` Verify frozen Sonar bug targets with the TypeScript compiler<br>`83bc256` Scout TypeScript bug rules with per-issue AST targets |
| [18](tirion-briefs/18-sonar-gate-and-evidence.md) | `sess_5fca8301eb436bda` | gpt-6.2-sol | 56 | failed | `074d4fe` Name the project and file in crew PR titles<br>`099a19d` Count each recovery spend reservation once<br>`7fde524` Cover denied Sonar access at shift startup<br>`89b8477` Check Sonar PR gates with shared controller settings |
| [18](tirion-briefs/18-sonar-gate-and-evidence.md) | `sess_2cea7e61eb87260e` | claude-sonnet-4-6 | 3 | completed |  |
| [18](tirion-briefs/18-sonar-gate-and-evidence.md) | `sess_e877e20c92a25014` | claude-sonnet-4-6 | 94 | completed | `9fdf53d` Derive S7767 evidence from the flagged function; detect broken evidence |
| [19](tirion-briefs/19-fix-4-regression-tests.md) | `sess_bcb5ed7200605840` | gpt-6.2-sol | 38 | completed | `51e08ae` Warn on unchecked Sonar gates in Omega proof receipts<br>`26e712e` Cancel the resumed Scout fixture on STOP<br>`3b05bb3` Give the accounting fixture time to reach idle<br>`5a83019` Distinguish pending and unchecked Sonar polls |
| [20](tirion-briefs/20-verify-run-completion-and-sonar-pr8.md) | `sess_e0ca41ac7e283c57` | gpt-6.2-sol | 51 | completed | `7a3968c` Exercise real recovery kills with a completed verification<br>`7d03737` Send frozen evidence to the compiler worker over stdin<br>`cdad01b` Trim trailing Sonar host slashes in linear time<br>`71e7ff3` Complete Omega verification runs when receipts are issued |
| [21](tirion-briefs/21-taskkill-partial-tree-exit-128.md) | `sess_4189d8637dc3223c` | gpt-6.2-sol | 17 | completed | `60efb48` Fix Windows taskkill partial-tree classification |
