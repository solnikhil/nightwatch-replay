# Crew versus one plain Tirion prompt

**The plain prompt offered far more patches, and two of them break the code. The crew offered four that build, and wrongly held back four good ones.**

Both sides got the same 17 SonarQube findings from the 6h 30m shift, on the same Umami commit, with the same model, request limit, cost cap and tools. The plain side ran one short prompt per finding. The [rules for the comparison](PROTOCOL.md) were written before it ran.

| | Crew | Plain prompt |
| --- | ---: | ---: |
| Findings | 17 | 17 |
| Paid sessions | 13 | 17 |
| Estimated AI cost | $0.73 | $0.90 |
| Patches offered for review | 4 | 17 |
| **Patches that break the build or type check** | **0** | **2** |
| Patches that only silence the warning with `void` | 0 | 9 |
| Good patches held back by mistake | 4 | 0 |

## The two that break

- [**Tracker build**](patches/job-4bbf91875c48c38f.diff). The patch removes the quotes around a build-time placeholder. Umami's tracker builds before the patch and fails after it, and all 36 tracker tests fail ([build and test output](tracker-build.txt)). It also adds a stray `.git-commit-msg.txt`. The crew's free check found that this code does not show the problem, so it stopped before paying for a session ([log](../night-shift.log), 10:31 IST).
- [**`react.ts`**](patches/job-622409a15b43f04a.diff). The patch adds a type error, because the callback needs three arguments and gets one. The crew's Fixer failed on this finding too, and nothing was published.

## Where the plain prompt did better

- **It offered 15 patches we did not see break anything.** If the goal is only to clear SonarQube warnings, the plain prompt gets further.
- **Its TestConsolePage patch is safer than the crew's.** It keeps the tracking calls running together. The crew's version, [PR 50](https://github.com/solnikhil/umami/pull/50), makes them wait for each other, so one failure can stop the rest.
- **The crew rejected [four good Prisma fixes](crew-prisma-patches/).** Its clean checkout lacks a generated file, so the tests could not load. With the file present, all four crew patches pass all 19 Prisma tests. So do the plain prompt's four ([test output](prisma-tests.txt)).

## What this does and doesn't show

- The nine `void` patches satisfy the SonarQube rule, which allows it. They fail the crew's check, which asks for the error to be handled. That is our stricter standard, not a bug in those patches. `results.json` marks all nine with `silencesWarningWithVoid`. Seven of them show the crew check's usual message; on the two `useLocale.ts` patches that check stopped earlier, for other reasons.
- Umami's own build and type check would catch both breaking patches, so a plain loop with good CI would too. The crew adds that checking, along with spend limits, crash recovery and a report.
- There was one run per finding. The crew ran during its shift with longer prompts, and the plain side ran later.
- Four patches have no type-check result here. Two plain checks and one crew check, for [PR 52](https://github.com/solnikhil/umami/pull/52), timed out. One plain patch is in a project whose settings our checker does not support. PR 52 did pass the same check during the shift, so "0 break" relies on that earlier result for one of the four.
- We did not open PRs for the plain patches, so they have no SonarQube result.

[Per-patch results](results.json) · [All 17 plain patches](patches/) · Scripts: [run](run.mjs), [judge](judge.mjs). The scripts need our local shift state, so they are here to read rather than to run.
