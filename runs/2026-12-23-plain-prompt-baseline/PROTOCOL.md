# Plain-prompt baseline: protocol (written before any session ran)

Question: on the same findings, what does the crew add over one plain `tirion --prompt`?

- Findings: all 17 findings the crew prepared in shift crew-20261223042758253. None added, none dropped.
- Baseline arm: one session per finding, no retry. The prompt holds only the Sonar rule, message, file and line.
- Held equal: base commit 71b7be542490, model claude-haiku-4-5-20251001, 12 model requests, 120 s, $0.35 session cap, tool permissions.
- Not equal: the crew ran inside its shift with a longer prompt written per rule. The baseline ran afterwards, up to 3 sessions at once.
- Baseline "would open a PR" = the session left a non-empty diff. A plain loop has no further check.
- Every baseline diff is then judged by the crew's own frozen check for that finding, a type check of the changed project,
  and the public tests that belong to the changed file.
- Published whatever the result. One run per finding, so differences of one or two findings mean little.
Written 2026-12-23T13:22:46Z
