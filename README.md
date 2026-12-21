# Nightwatch Replay

**Local vertical slice for trusted Umami checkouts.** The current controller stages a local draft. Publishing and live PR analysis are pending. Environment filtering and worktrees do not provide OS-level isolation. Use a disposable restricted worker account without publishing credentials for candidate execution. See [baseline setup and observed failures](tools/BASELINE.md). The replay harness targets one date helper with four predefined cases. The shift scheduler and automatic case minimization are not implemented.

Durable overnight autonomous static-finding repair, independent evidence freezing, bounded headless Tirion execution, differential replay, commit-bound receipts, and 9AM HTML verification reporting — built for Windows + Node 24 (no Docker).

## Architecture

1. **Read-Only Static Analysis & Independent TZ Verification (`src/umami-analyzer.ts`)**
   - Uses the TypeScript Compiler API to inspect target Umami code read-only (`../umami-reference`).
   - Independently verifies the known `src/lib/date.test.ts` `Asia/Kolkata` (+05:30) vs `UTC` discrepancy: proves mathematically that `src/lib/date.ts#getPeriodDateRange` is correct and `date.test.ts:48` (`new Date('2026-07-24T12:00:00')` without `Z`) is a host-timezone-leaking test fixture, so protected tests run under `TZ=UTC`.
   - Identifies real production-code static finding **`UMAMI-DATE-001`** in `src/lib/date.ts#getOffsetDateRange` (`DateRange.num` is optional and `undefined` on explicit `range:<start>:<end>` objects, causing `num * offset === NaN` and `Invalid Date` outputs) and maps public test coverage across `src/**/*.test.ts`.
2. **Independent Evidence Freeze Outside Worktree (`src/evidence-freezer.ts`)**
   - Minimizes and freezes standalone reproduction & verification evidence (`finding.json`, `repro.test.mjs`, `manifest.json`) with SHA-256 digests strictly **outside** the editable repair worktree (`assertEvidenceOutsideWorktree` fails closed).
3. **Clean Local Worktree & Fail-Closed Isolation (`src/worktree-manager.ts`, `src/isolation.ts`)**
   - Mirrors the read-only reference repo into `<stateDir>/mirror.git` and creates an isolated worktree under `<stateDir>/worktrees/<runId>` so the reference repo's git state is never mutated. (On Windows, `node_modules` is linked via a directory junction for local dependency resolution; junctions are writable filesystem pointers, not read-only mounts.)
   - Strips controller-only publishing credentials (`GH_TOKEN`, `GITHUB_TOKEN`, `SONAR_TOKEN`, `NPM_TOKEN`, etc.) via strict allowlist + fail-closed assertion (`assertWorkerEnvFailClosed`).
   - Snapshots SHA-256 digests of all pre-existing tests before worker execution; rejects any modification/deletion fail-closed while allowing additive regression test files.
4. **Bounded Headless Tirion Repair (`src/tirion-runner.ts`)**
   - Performs atomic SQLite WAL prelaunch spend reservation (`BEGIN IMMEDIATE`) **before** launching `tirion.exe`, and enforces Tirion's native hard session cost cap via `TIRION_SESSION_COST_CAP_USD` alongside `--max-model-requests` and `--timeout`.
   - Runs Tirion headlessly (`--mode build --access workspace --shell-sandbox required --no-subagents --in-process --ephemeral --max-model-requests <N> --timeout <S> --format result-json`) with bounded retries and Windows process-tree cleanup (`src/win-process-tree.ts`, constructed via a bounded headless Tirion session).
   - Note: Automated unit and kill/resume tests use an explicit offline deterministic patch driver (`--driver deterministic_test_patch`); real end-to-end trials use `--driver tirion`.
5. **Differential Replay, Sonar Gate, Commit-Bound Receipts & 9AM HTML Report (`src/verifier.ts`, `src/sonar-gate.ts`, `src/receipt.ts`, `src/report-html.ts`, `src/report-server.ts`)**
   - Replays frozen independent evidence on clean detached checkouts of `baseCommit` (reproducing failure) and `headCommit` (proving fix + zero regression on protected public tests + passing additive tests).
   - Evaluates Sonar PR candidate analysis graph using controller-only credentials; when unavailable, keeps PR candidates in **`draft`** state.
   - Issues a canonical SHA-256 **Commit-Bound Receipt** (`baseCommit`, `headCommit`, `verifierVersion`) plus a validated `@future-agi/omega-core` `OmegaEvidenceProofReceipt` in `SqliteOmegaProofReceiptStore`.
   - Renders a self-contained **9AM HTML Report** with a live **Replay Verification** button backed by `POST /api/replay/:runId`.
6. **Authoritative Omega Checkpoints & Crash Recovery (`src/omega-checkpoints.ts`, `src/ledger-store.ts`, `src/pipeline.ts`)**
   - Persists every pipeline stage checkpoint in `@future-agi/omega-core`'s `SqliteDurableRunStore` (Node 24 `node:sqlite`, WAL mode).
   - Recovers crashed/killed runs via `SqliteDurableRunStore.recoverStale` and enforces `UNIQUE(idempotency_key)` on SQLite WAL `pr_publications` to deduplicate local draft records. No GitHub PR is created by this slice.

## Usage

```powershell
# Typecheck and build
npm run typecheck
npm run build

# Run full unit + real OS kill/resume + live HTTP replay tests
npm test

# Run live Nightwatch Replay slice with real headless Tirion on ../umami-reference
npx tsx src/cli.ts run --repo ..\umami-reference --state-dir .\.nightwatch-live --run-id umami-live-1 --max-budget-usd 1.0 --max-attempts 2

# Serve 9AM HTML report with working Replay button
npx tsx src/cli.ts serve --state-dir .\.nightwatch-live --port 4319

# Replay from CLI directly
npx tsx src/cli.ts replay --state-dir .\.nightwatch-live --run-id umami-live-1
```
