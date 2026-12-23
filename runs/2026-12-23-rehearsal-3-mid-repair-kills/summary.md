# Crew run crew-20261222225100732
ended: deadline

## Good morning. Nothing is ready to merge, and here is why.
Ran for 0h 30m · 2 restarts · about $0.60 of a $1.50 limit spent on AI.

- **3 repairs in the queue, 0 ready to approve.** SonarQube passed 3 of 3 on the exact commit. No public test ran for 3 of 3, so those stay in draft.

## Problems
- fix_failed job-160c792801216592: The independent check rejected the patch: the promise chain has an empty or unproven rejection handler.
- fix_failed job-54713353b98984fa: Tirion used all 12 model requests before it finished.
- fix_failed job-c7153f2c7f43e9ec: Tirion used all 12 model requests before it finished.
- fix_failed job-23e4ce336a332608: Tirion used all 12 model requests before it finished.
- pr_blocked PR #34: public tests not_run; left as draft
- pr_blocked PR #35: public tests not_run; left as draft
- pr_blocked PR #36: public tests not_run; left as draft
- unfinished_job job-622409a15b43f04a: last step: verifier: candidate (49651 ms): retry_job: rejected once: evidence check fail: new TypeScript errors: src/lib/react.ts: TS2554: Expected 3 arguments, but got 1. [return cloneChildren(items.map((item) => chi...
- unfinished_job job-4eebc110a4e98183: last step: job; fixer fix_job (queued)
- unfinished_job job-7b9710d59a49448c: last step: job; fixer fix_job (queued)
- unfinished_job job-897bddca833f2cf8: last step: job; fixer fix_job (queued)
- unfinished_job job-19ad632a34d88bc7: last step: job; fixer fix_job (queued)
- unfinished_job job-3f2018dbff4645b2: last step: job; fixer fix_job (queued)
- unfinished_job job-5b882696788f79da: last step: job; fixer fix_job (queued)
- unfinished_job job-34ef1a3bc56d46f2: last step: job; fixer fix_job (queued)
- unfinished_job job-156d728a5f006ac1: last step: job; fixer fix_job (queued)
- unfinished_job job-0d18ac0b7be7d8f1: last step: job; fixer fix_job (queued)
- unfinished_job job-23dd12389f5058db: last step: job; fixer fix_job (queued)
- unfinished_job job-d7d17717b3cc5a32: last step: job; fixer fix_job (queued)
- unfinished_job job-77c0d9e9701b01bb: last step: job; fixer fix_job (queued)
- unfinished_job job-72ac033c8feb62f6: last step: job; fixer fix_job (queued)
- unfinished_job job-2fc35991fce1d7bc: last step: job; fixer fix_job (queued)
- unfinished_job job-9bb6a65eeb94ade1: last step: job; fixer fix_job (queued)
- unfinished_job job-663fd0a1cc2e99e4: last step: job; fixer fix_job (queued)
- unfinished_job job-b61e684c495d83b2: last step: job; fixer fix_job (queued)
- unsettled_spend budget: 1 unsettled reservations ($0.35 charged at their reserved amounts)
- deadline_overrun run: stopped 234 ms after deadline

## Time totals
Elapsed wall time: 1800234 ms (30m 0s).
Repair window: 26m 6s (1565774 ms; 2026-12-22T22:52:17.779Z -> 2026-12-22T23:18:23.553Z).
Repair 1060155 ms (incl. Scout scans and SonarQube polling); drift 107211 ms; flaky 349985 ms; idle 134524 ms. Overhead (controller and restarts) 148359 ms (2m 28s); tracked + overhead = 1800234 ms (30m 0s).

## Controller restarts & recovery
2 automated controller restart(s); what was interrupted is recorded for 2.
- 2026-12-22T23:01:09.818Z (controller_restart): Controller restart #2 (taskkill PID 5860): cut off fixer step "fix_job", which was started again after the restart; work in flight finished after the restart (mailbox:d-c039d5d2bd36de3152d37e73).
- 2026-12-22T22:54:32.674Z (controller_restart): Controller restart #1 (taskkill PID 15444): cut off fixer step "fix_job", which was started again after the restart; work in flight finished after the restart (mailbox:d-482bee69b4f867177eaac686).

## Watcher activity
5 Scout refreshes, 0 SonarQube rechecks, 9 flaky rounds, 0 flaky diagnoses queued, 0 drift alarms; 5 upstream fetches (0 failed), 11 backlog and 0 new drift steps (6 total Scout scans incl. initial; 4 Publisher SonarQube PR checks; 45 flaky trials).

## Pull requests
- PR #34 at 8eda6962cbfeba4d6bf58e4cbd524aab74c38c00: pr_blocked, SonarQube passed — public tests not_run; left as draft
- PR #35 at 4fbeef85f1fae32e04ca53e90813f343fb6f25e4: pr_blocked, SonarQube passed — public tests not_run; left as draft
- PR #36 at 8029fa38920ea119c642ec71fa181f0847ae6fdb: pr_blocked, SonarQube passed — public tests not_run; left as draft

## Service limits

## Crew handoffs
- job-160c792801216592: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/tracker/index.ts
  - fixer → reporter: fix_failed — The independent check rejected the patch: the promise chain has an empty or unproven rejection handler.
- job-54713353b98984fa: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/tracker/index.ts
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/tracker/index.ts
  - fixer → reporter: fix_failed — Tirion used all 12 model requests before it finished.
- job-622409a15b43f04a: Do not pass function `children` directly to `.map(…)`.
  - scout → fixer: fix_job — sonarqube typescript:S7727 in src/lib/react.ts
  - fixer → verifier: candidate — attempt 1 committed
  - verifier → fixer: retry_job — rejected once: evidence check fail: new TypeScript errors: src/lib/react.ts: TS2554: Expected 3 arguments, but got 1. [return cloneChildren(items.map((item) => children(item)), handler, options);]; evidence check fail: new TypeScript errors: src/lib/react.ts: TS2554: Expected 3 arguments, but got 1. [return cloneChildren(items.map((item) => children(item)), handler, options);]
- job-2f83918685c35f57: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/app/(main)/console/[websiteId]/TestConsolePage.tsx
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/app/(main)/console/[websiteId]/TestConsolePage.tsx
  - fixer → verifier: candidate — attempt 1 committed
  - verifier → publisher: verified — verified from a clean checkout; public tests not_run; public tests: not run (no public test files selected); additive tests: not run (no additive tests to run)
  - publisher → reporter: pr_blocked — public tests not_run; left as draft
- job-39d9f8b2764babf1: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/app/(main)/console/[websiteId]/TestConsolePage.tsx
  - fixer → verifier: candidate — attempt 1 committed
  - verifier → publisher: verified — verified from a clean checkout; public tests not_run; public tests: not run (no public test files selected); additive tests: not run (no additive tests to run)
  - publisher → reporter: pr_blocked — public tests not_run; left as draft
- job-c7153f2c7f43e9ec: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/app/(main)/console/[websiteId]/TestConsolePage.tsx
  - fixer → reporter: fix_failed — Tirion used all 12 model requests before it finished.
- job-6443a73b374e989b: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/app/(main)/console/[websiteId]/TestConsolePage.tsx
  - fixer → verifier: candidate — attempt 1 committed
  - verifier → publisher: verified — verified from a clean checkout; public tests not_run; public tests: not run (no public test files selected); additive tests: not run (no additive tests to run)
  - publisher → reporter: pr_blocked — public tests not_run; left as draft
- job-23e4ce336a332608: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/app/(main)/console/[websiteId]/TestConsolePage.tsx
  - fixer → reporter: fix_failed — Tirion used all 12 model requests before it finished.
- job-4eebc110a4e98183: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/app/(main)/console/[websiteId]/TestConsolePage.tsx
- job-7b9710d59a49448c: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/app/(main)/console/[websiteId]/TestConsolePage.tsx
- job-897bddca833f2cf8: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/app/(main)/console/[websiteId]/TestConsolePage.tsx
- job-19ad632a34d88bc7: Use `Math.trunc` instead of `~~`.
  - scout → fixer: fix_job — sonarqube typescript:S7767 in src/components/metrics/MetricCard.tsx
- job-3f2018dbff4645b2: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/app/(main)/console/[websiteId]/TestConsolePage.tsx
- job-5b882696788f79da: Use `Math.trunc` instead of `~~`.
  - scout → fixer: fix_job — sonarqube typescript:S7767 in src/app/(main)/websites/[websiteId]/(reports)/breakdown/Breakdown.tsx
- job-34ef1a3bc56d46f2: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/app/(main)/console/[websiteId]/TestConsolePage.tsx
- job-156d728a5f006ac1: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/app/(main)/console/[websiteId]/TestConsolePage.tsx
- job-0d18ac0b7be7d8f1: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/app/(main)/UpdateNotice.tsx
- job-23dd12389f5058db: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/app/(main)/websites/[websiteId]/settings/ShareEditForm.tsx
- job-d7d17717b3cc5a32: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/app/logout/LogoutPage.tsx
- job-77c0d9e9701b01bb: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/components/hooks/useCountryNames.ts
- job-72ac033c8feb62f6: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/components/hooks/useLanguageNames.ts
- job-2fc35991fce1d7bc: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/components/hooks/useLocale.ts
- job-9bb6a65eeb94ade1: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/components/hooks/useLocale.ts
- job-663fd0a1cc2e99e4: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/components/input/LanguageMenu.tsx
- job-b61e684c495d83b2: Promises must be awaited, end with a call to .catch, end with a call to .then with a rejection handler or be explicitly marked as ignored with the `void` operator.
  - scout → fixer: fix_job — sonarqube typescript:S9383 in src/components/modals/TwoFactorSetupModal.tsx

Budget: $0.954779 committed of $1.5; 1 unsettled reservations.
