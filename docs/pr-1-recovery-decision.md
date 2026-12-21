# Umami PR #1 Recovery Decision

- **Pull Request:** https://github.com/solnikhil/umami/pull/1 (`isDraft: true`, `state: OPEN`, base `master`, head branch `nightwatch/umami-sonar-s7767-m2`)
- **Decision:** **Leave PR #1 at its original verified, Sonar-bound commit `99498970a9615b66c5d9fa97e42b62176534a655`. Do NOT push the local recovered commit `e32db21002085831306cb038015775e371a68c32`.**

## Evidence & Rationale

| Property | Original PR #1 Commit (`.nightwatch-m2-live`) | Local Recovered Commit (`.nightwatch-m2-recovery`) |
| --- | --- | --- |
| Commit SHA | `99498970a9615b66c5d9fa97e42b62176534a655` | `e32db21002085831306cb038015775e371a68c32` |
| Parent SHA | `71b7be542490e6b7b342e4cf6873af592fbc1833` | `71b7be542490e6b7b342e4cf6873af592fbc1833` |
| Git Tree SHA | `aa66f173ce01f55f67915bb8bf98166bcbabc4ad` | `aa66f173ce01f55f67915bb8bf98166bcbabc4ad` |
| Patch SHA-256 | `981c44410113c7202c957961ff000dff12aa2aefc9763414b3249182e8c5d9eb` | `981c44410113c7202c957961ff000dff12aa2aefc9763414b3249182e8c5d9eb` |
| Commit Timestamp | `1797875352 +0530` (2026-12-21T17:49:12Z) | `1797876097 +0530` (2026-12-21T18:01:37Z) |
| SonarCloud PR #1 Gate | `OK`, 0 new issues, SHA-bound (`2026-12-21T17:52:17+0000`) | Unbound (`commitBound: false`, rightly rejected by Nightwatch) |
| Receipt ID | `rcpt_be652e1aee8efc6c` | `rcpt_5b530ec1b8eb3298` |

1. **Non-fast-forward / no-force-push constraint:** Both `9949897` and `e32db21` are direct children of `71b7be542490e6b7b342e4cf6873af592fbc1833` (sibling commits). Pushing `e32db21` to `refs/heads/nightwatch/umami-sonar-s7767-m2` is a non-fast-forward update that would require `--force`, which violates both Nightwatch's publisher invariant (`never force-push`) and the task rules.
2. **Byte-for-byte identical tree and patch:** Both commits produce the exact same Git tree (`aa66f173ce01f55f67915bb8bf98166bcbabc4ad`) and patch SHA-256 (`981c44410113c7202c957961ff000dff12aa2aefc9763414b3249182e8c5d9eb`). The only difference is the commit timestamp created during the crash-recovery exercise.
3. **Existing PR #1 verification confirmed live:**
   - `gh pr list -R solnikhil/umami --head nightwatch/umami-sonar-s7767-m2 --state all` returns **exactly 1 PR** (`#1`, `OPEN`, `isDraft: true`, head `99498970a9615b66c5d9fa97e42b62176534a655`).
   - GitHub check run `SonarCloud Code Analysis`: `COMPLETED` / `SUCCESS`; SonarCloud public API reports `qualityGateStatus: OK`, `0` new issues, bound to `99498970a9615b66c5d9fa97e42b62176534a655`.
   - Independent replay (`node dist/cli.js replay --state-dir .\.nightwatch-m2-live --run-id umami-sonar-s7767-m2`, replay ID `rpl_ab9a66cc8d1a43`) re-verified `differentialVerdict: fixed`, `baseReproducedDefect: true` (minimized input `2147483648` overflows to `seconds: -4294967288, ms: 4294967296000`; neighbor `2147483647` passes), `headFixedDefect: true`, `12/12` public tests passing, `251` protected test files untouched, and `receiptVerification.valid: true`.
   - PR #1 remains a draft; no merge occurred; upstream `umami-software/umami` was never touched.
