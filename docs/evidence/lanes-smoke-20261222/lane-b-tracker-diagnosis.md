# Flaky Test Diagnosis — `src/tracker/index.test.ts`

- **Evidence Kind:** `rerun_statistics` *(never shown as behavioral_replay)*
- **Base Commit:** `71b7be542490`
- **Classification:** `flaky` (rule: `min_2_fail_2_pass_wilson_95`)
- **Base Rerun Results (TZ=UTC):** 2/20 failed (10.0%, 95% Wilson CI [2.8%, 30.1%])
- **Timing:** mean 10104ms (min 9733ms, max 10423ms)
- **Root Cause Location:** `existing_test_file`
- **Repair Eligible (without touching existing tests):** No (diagnosis-only for human review; no code PR)
- **Recommended Action:** `diagnosis_only_human_review`

## Diagnosis Summary

Flakiness in src/tracker/index.test.ts (2/20 failed under TZ=UTC; order-dependent under shuffle) originates in the existing test file's shared jsdom state, accumulated listeners across vi.resetModules() re-imports, and short setTimeout races. Per Nightwatch policy, existing test files are never edited -> diagnosis-only for human review.

## Signals Captured

- **Target Source Files:** `src/tracker/index.ts`
- **Shared State Signals:** addEventListener_without_matching_remove, window_global_mutation, document_defineProperty, vi_resetModules_shared_dom, location_hash_or_history_mutation, shared_listener_leak_comment
- **Timer Signals:** setTimeout_usage, vi_waitFor_polling, vi_useFakeTimers, wall_clock_Date_or_performance
- **Order Dependence:** Tested 2 shuffle seed(s) [101, 202]: 1/2 failed (seed=101:PASS, seed=202:FAIL).
- **Environment / TZ Dependence:** Passed under all checked TZ variants (Asia/Kolkata, America/New_York).

## Failing Assertions Observed

- AssertionError: expected "vi.fn()" to not be called at all, but actually been called 2 times[90m
