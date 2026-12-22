# Brief 12: Step 5 (Part 2) — MIT LICENSE, 6-role Omega Crew README, and `.gitignore` for `runs/`

Brief 11 is accepted: `npm run typecheck`, `npm run build`, and `npm run test:coverage` all passed with
**86.9% LCOV coverage** (threshold 80%), and zero legacy `pipeline.ts`/`shift-runner.ts` imports remain.

Complete the final documentation and packaging items for the WeMakeDevs Night Shift submission.

## Commands (important)
Any shell command over 30 seconds kills this session. Never run vitest directly; `npx` is blocked.
- `node ../tirion-tools/job.mjs test tests/foo.test.ts` starts tests and waits up to 20 seconds.
- One helper call per shell command, never chained. On STILL RUNNING call
  `node ../tirion-tools/job.mjs wait`, repeat until FINISHED. If it says RUNNER DOWN, stop and report it.
Pass `yield_time_ms: 30000` on `tsc --noEmit` and `tsc`. Do not run the full suite; the reviewer runs CI.

## Items
1. **Add MIT `LICENSE` at the repository root:**
   Standard MIT License, `Copyright (c) 2026 Nikhil Solanki`.
2. **Update `.gitignore` for committed `runs/` exports:**
   `--runs-dir runs/<run-id>` writes `run-log.txt`, `summary.md`, `morning-report.html`, and `morning-report.json`.
   Update the `runs/` section of `.gitignore` so redacted exported files inside `runs/` (`*.log`, `*.txt`, `*.md`,
   `*.html`, `*.json` at top level or inside one `runs/<dir>/` subdirectory) are trackable by git while keeping
   `.sqlite*`, worktrees, `.env`, and `.nightwatch-*` strictly ignored.
3. **Update `README.md` accurately for the 6-role Omega Crew:**
   - Replace the old single-loop architecture diagram with the real **6-role Omega Crew** diagram and role table:
     - **Scout** (`src/crew/roles/scout.ts`) — triages live SonarCloud issues & flaky suites, skips jobs already in
       journal/open PRs.
     - **Fixer** (`src/crew/roles/fixer.ts`) — freezes evidence and runs bounded headless `tirion --prompt` in an
       isolated, token-free git worktree under pre-reserved budget caps.
     - **Verifier** (`src/crew/roles/verifier.ts`) — independent of Fixer; replays commit from a clean detached
       checkout, enforces protected-test SHA-256 integrity, records honest tri-state (`pass` / `fail` / `not_run`),
       and rejects back to Fixer at most once before escalating to `needs_human`.
     - **Publisher** (`src/crew/roles/publisher.ts`) — opens/reuses Draft PRs carrying the crew marker, persists
       commit-bound SonarQube gate records (`SonarGateStore`), keeps PRs draft unless `--allow-promote-ready` is
       explicitly passed AND both SonarQube and public tests pass, and classifies `never_analysed` honestly without
       stalling the shift.
     - **Watcher** (`src/crew/roles/watcher.ts`) — runs on Omega's durable schedule (`planOmegaDurableTaskSchedule`),
       tracks upstream drift (`broken` / `conflict` / `obsolete`), reruns flaky suites across timezones, rechecks
       unanalysed PRs, and wakes Scout for new work.
     - **Reporter** (`src/crew/roles/reporter.ts`) — builds `crew-report.md`, `morning-report.html`, and
       `morning-report.json` (plus `--runs-dir` redacted exports) strictly from recorded state, listing problems
       first and showing every job's role-to-role handoffs, pauses, and latest PR state with history.
   - Document the exact `@future-agi/omega-core` (1.9.0) primitives used: `FileAgentMailboxStore` (WAL-backed,
     enforced `allowedPeerEdges`), `FileOmegaDurableTaskJournalStore` (`runOmegaDurableTaskEpoch`),
     `planOmegaDurableTaskSchedule`, and `SqliteOmegaProofReceiptStore`.
   - Fix **every** CLI Usage example in `README.md` so it matches the actual current CLI flags (remove deleted
     `--lane-schedule interleaved` and `--source sonarcloud` flags which the crew rejects; show `--watch`,
     `--runs-dir`, `--receipts`, `--upstream-url`, `--upstream-ref`, and `recovery-proof run --kills 2`).
   - Add a clear, transparent **AI Tools Used** section (required by WeMakeDevs Night Shift rules):
     - **Tirion** (main build tool & overnight runtime repair agent): designed and built the entire 6-role Omega
       crew core (`src/crew/`), drift/watch engines (`src/drift-lane.ts`, `src/drift-command.ts`,
       `src/watch-shift.ts`, `src/runs-export.ts`), helper extraction & legacy core removal (`src/evidence-prep.ts`,
       `src/pr-markdown.ts`, `src/scoped-tirion.ts`), and executes every headless repair session inside Fixer.
       Design plan and briefs are in `docs/omega-crew-plan.md` and `docs/tirion-briefs/`.
     - **Claude Code, OpenAI Codex, and Gemini** (supporting tools): used for initial project scaffolding, early
       supporting modules (`sonar-scout`, `sonar-gate`, `morning-report`, `ledger-store`, `evidence-freezer`,
       `lane-a-additive-test`, `lane-b-flaky-test`), architecture planning, independent code audits, and test
       review.
   - Keep the existing **Evidence Integrity Notices (`CORRECTION.md`)**, **Evidence Kinds & Their Limits**,
     **Known Limitations**, and **CI & SonarCloud Quality Gate** sections accurate and honest. Reference `LICENSE`
     (MIT).
4. **Keep `docs/demo-script.md` and `docs/long-run-runbook.md` consistent** ONLY if any deleted flags
   (`--lane-schedule`, `--source`) appear in their launch commands (small cleanup; keep historical notes intact).

## Rules
- No paid Tirion runs from code or tests, no pushes, no GitHub or SonarQube writes.
- Do not fabricate or overstate any run metrics; only cite verified existing evidence and clearly note that the
  new 6-role crew's 6+ hour unattended run is next.
- Confirm `npm run typecheck` (`tsc --noEmit`) still passes and commit cleanly.
