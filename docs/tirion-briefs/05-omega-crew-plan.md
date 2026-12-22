# Brief 5: plan the rewrite of the core as a real Omega crew

Plan only. Write `docs/omega-crew-plan.md`, commit it, and change nothing else. Do not push.

## Why
Most of the old core (`src/pipeline.ts`, `src/shift-runner.ts`, `src/omega-checkpoints.ts`) was written with
other tools. It uses Omega only as a checkpoint store: one controller loop does everything, and there are no
agents with roles. We are replacing that core. You are its author: design it, do not port it line by line.

## What the hackathon asks for
- Agents with clear roles that hand work to each other, running on Omega.
- Progress saved properly; no finished work repeated after a restart (kill -9 at any moment).
- At least 6 hours unattended, with a readable timestamped log in `runs/`.
- Agents read SonarQube, send every code fix to headless `tirion --prompt`, and no PR counts as ready until
  SonarQube passes. A real team would leave it running.

## Starting point for the roles (improve on it if you have reasons)
- Scout: reads open SonarQube issues, picks work, hands a job to Fixer.
- Fixer: runs `tirion --prompt` in an isolated worktree under a spend cap, hands the commit to Verifier.
- Verifier: independent of Fixer; reruns evidence and public tests, and rejects with a reason. A rejection goes
  back to Fixer once, then to a person.
- Publisher: opens or reuses a draft PR and waits for the SonarQube gate on that exact commit.
- Watcher: re-checks open PRs as upstream moves (`src/drift-lane.ts`) and reruns flaky suites.
- Reporter: writes the Morning Report from what the others recorded.

## Study first
- Omega source and examples in `.nightwatch-job/omega-src` (read only, ignored by git): cookbook 39, 40, 41, 43,
  45 and 46, and the durable run, job queue, mailbox and orchestration APIs. We use `@future-agi/omega-core`
  1.9.0 from npm. Check that every API you plan to use is exported by that installed version.
- The three old files above, plus the modules they call.

## The plan must cover
1. Which Omega APIs carry the roles, the handoffs, the durable state and the schedule, with their file
   references. Prefer Omega's own mechanisms to home-made ones. Say where Omega does not fit, and why.
2. Each role: input message, output message, what it may do, and what it must never do.
3. What survives a kill at each point, and why no finished step, paid session or PR is repeated.
4. File layout under `src/crew/`, with small files. Which existing modules stay as tools the agents call, which
   get rewritten, and which are deleted at the end. Files over 600 lines need a reason.
5. Spend cap, pacing, deadline, stop file, one controller at a time, heartbeats, and the run log.
6. Honest records, including two known faults to design out:
   - `runVitestFiles` reports "No test files specified" as a pass, so ten public PRs claim "public tests pass"
     when none ran. "Not run" must be a separate state everywhere.
   - When SonarQube never analyses a PR, the crew must say so, keep the PR blocked, and not spend the night
     waiting on it.
7. How the CLI keeps `shift`, `preflight`, `recovery-proof run` and `drift` working on the new core.
8. Which old tests still apply unchanged, which must be rewritten because they test old internals, and the new
   tests, including a real process-tree kill during each role.
9. Three to five build steps, each small enough for one session and leaving the repo working.

Keep it under 250 lines, concrete, and honest about risks.

## Commands
A shell command over 30 seconds kills this session. `npx` is blocked. Run no tests in this session.
