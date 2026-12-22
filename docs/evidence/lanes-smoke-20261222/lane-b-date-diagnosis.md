# Flaky Test Diagnosis — `src/lib/date.test.ts`

- **Evidence Kind:** `rerun_statistics` *(never shown as behavioral_replay)*
- **Base Commit:** `71b7be542490`
- **Classification:** `consistently_passing` (rule: `min_2_fail_2_pass_wilson_95`)
- **Base Rerun Results (TZ=UTC):** 0/20 failed (0.0%, 95% Wilson CI [0.0%, 16.1%])
- **Timing:** mean 18960ms (min 18086ms, max 20064ms)
- **Root Cause Location:** `existing_test_file`
- **Repair Eligible (without touching existing tests):** No (diagnosis-only for human review; no code PR)
- **Recommended Action:** `diagnosis_only_human_review`

## Diagnosis Summary

Suite src/lib/date.test.ts passed 20/20 under TZ=UTC but failed under non-UTC TZ variant(s) due to local-timezone Date fixture inside the existing test file. Existing tests must remain untouched -> diagnosis-only.

## Signals Captured

- **Target Source Files:** `src/lib/date.ts`
- **Shared State Signals:** none detected
- **Timer Signals:** vi_useFakeTimers, wall_clock_Date_or_performance
- **Order Dependence:** Tested 2 shuffle seed(s) [101, 202]: 0/2 failed (seed=101:PASS, seed=202:PASS).
- **Environment / TZ Dependence:** Failed under TZ variant(s): Asia/Kolkata (getPeriodDateRange resolves today using the supplied timezone before converting to UTC).

## Failing Assertions Observed

- None observed in TZ=UTC trials.
