# Umami SonarCloud Full Scout Ranking (All 153 Open Issues)

- **Project:** `solnikhil_umami`
- **Branch:** `master` @ `71b7be542490e6b7b342e4cf6873af592fbc1833`
- **Fetched At:** `2026-12-21T20:01:09.949Z`
- **Total Open Issues Ranked:** 153
- **Replayable Issues:** 34 (across 27 grouped candidates)
- **Skipped (Non-Replayable) Issues:** 119
- **Full Machine-Readable Artifact:** `docs/umami-sonar-scout-ranking.json`

## Skip Reason Breakdown

| Skip Reason Code | Count |
| --- | ---: |
| `unsupported_rule` | 41 |
| `missing_public_test` | 33 |
| `non_source_or_script` | 22 |
| `security_or_hotspot` | 20 |
| `sensitive_file` | 3 |

## Replayable Issues (Ranks 1-34)

| Rank | Score | Rule | File:Line | Symbol | Oracle Kind | Public Test | Framework Coupled |
| ---: | ---: | --- | --- | --- | --- | --- | --- |
| 1 | 145 | `typescript:S7767` | `src/lib/format.ts:5` | `parseTime` | `behavioral_minimized` | `src/lib/format.test.ts` | no |
| 2 | 145 | `typescript:S7767` | `src/lib/format.ts:6` | `parseTime` | `behavioral_minimized` | `src/lib/format.test.ts` | no |
| 3 | 145 | `typescript:S7767` | `src/lib/format.ts:7` | `parseTime` | `behavioral_minimized` | `src/lib/format.test.ts` | no |
| 4 | 145 | `typescript:S7767` | `src/lib/format.ts:8` | `parseTime` | `behavioral_minimized` | `src/lib/format.test.ts` | no |
| 5 | 145 | `typescript:S7767` | `src/lib/format.ts:9` | `parseTime` | `behavioral_minimized` | `src/lib/format.test.ts` | no |
| 6 | 105 | `typescript:S8786` | `src/lib/api-url.ts:9` | `trimTrailingSlash` | `static_plus_public_test` | `src/lib/api-url.test.ts` | no |
| 7 | 105 | `typescript:S8786` | `src/lib/charts.ts:17` | `renderDateLabels` | `static_plus_public_test` | `src/lib/charts.test.ts` | no |
| 8 | 105 | `typescript:S8786` | `src/lib/match-configured-path.ts:14` | `normalizeBasePath` | `static_plus_public_test` | `src/lib/match-configured-path.test.ts` | no |
| 9 | 105 | `typescript:S8786` | `src/lib/params.ts:79` | `filtersObjectToArray` | `static_plus_public_test` | `src/lib/params.test.ts` | no |
| 10 | 105 | `typescript:S8786` | `src/lib/params.ts:155` | `parsePropertyFilters` | `static_plus_public_test` | `src/lib/params.test.ts` | no |
| 11 | 105 | `typescript:S8786` | `src/lib/share.ts:17` | `excludeShareFilterParam` | `static_plus_public_test` | `src/lib/share.test.ts` | no |
| 12 | 100 | `typescript:S7773` | `src/lib/colors.ts:30` | `hex2RGB` | `static_plus_public_test` | `src/lib/colors.test.ts` | no |
| 13 | 100 | `typescript:S7773` | `src/lib/colors.ts:31` | `hex2RGB` | `static_plus_public_test` | `src/lib/colors.test.ts` | no |
| 14 | 100 | `typescript:S7773` | `src/lib/colors.ts:32` | `hex2RGB` | `static_plus_public_test` | `src/lib/colors.test.ts` | no |
| 15 | 95 | `typescript:S8786` | `src/app/mcp/route.ts:29` | `<module>` | `static_plus_public_test` | `src/app/mcp/route.test.ts` | no |
| 16 | 95 | `typescript:S8786` | `src/app/mcp/route.ts:30` | `<module>` | `static_plus_public_test` | `src/app/mcp/route.test.ts` | no |
| 17 | 95 | `typescript:S8786` | `src/lib/prisma.ts:311` | `parseFilters` | `static_plus_public_test` | `src/lib/prisma.test.ts` | yes |
| 18 | 95 | `typescript:S8786` | `src/lib/request.ts:46` | `parseRequest` | `static_plus_public_test` | `src/lib/request.test.ts` | yes |
| 19 | 95 | `typescript:S8786` | `src/lib/request.ts:118` | `getRequestFilters` | `static_plus_public_test` | `src/lib/request.test.ts` | yes |
| 20 | 90 | `typescript:S8786` | `packages/api-client/src/http.ts:11` | `trimSlashes` | `static_plus_public_test` | `packages/api-client/src/http.test.ts` | no |
| 21 | 90 | `typescript:S8786` | `packages/api-client/src/http.ts:23` | `buildPath` | `static_plus_public_test` | `packages/api-client/src/http.test.ts` | no |
| 22 | 90 | `typescript:S8786` | `packages/mcp/src/stdio.ts:15` | `trimSlashes` | `static_plus_public_test` | `packages/mcp/src/stdio.test.ts` | no |
| 23 | 90 | `typescript:S8786` | `src/components/hooks/useFilters.ts:65` | `useFilters` | `static_plus_public_test` | `src/components/hooks/useFilters.test.ts` | no |
| 24 | 90 | `typescript:S7773` | `src/lib/data.ts:46` | `getStringValue` | `static_plus_public_test` | `src/lib/data.test.ts` | no |
| 25 | 80 | `typescript:S8786` | `src/components/hooks/useFilterParameters.ts:21` | `useFilterParameters` | `static_plus_public_test` | `src/components/hooks/useFilterParameters.test.ts` | yes |
| 26 | 80 | `typescript:S8786` | `src/queries/sql/heatmap/getHeatmap.ts:766` | `omitHeatmapPathFilters` | `static_plus_public_test` | `src/queries/sql/heatmap/getHeatmap.test.ts` | yes |
| 27 | 80 | `typescript:S7773` | `src/lib/clickhouse.ts:333` | `getPropertyFilterQuery` | `static_plus_public_test` | `src/lib/clickhouse.test.ts` | yes |
| 28 | 80 | `typescript:S7773` | `src/lib/clickhouse.ts:454` | `getEventPropertyFilterQuery` | `static_plus_public_test` | `src/lib/clickhouse.test.ts` | yes |
| 29 | 80 | `typescript:S7773` | `src/lib/clickhouse.ts:577` | `getSessionPropertyFilterQuery` | `static_plus_public_test` | `src/lib/clickhouse.test.ts` | yes |
| 30 | 80 | `typescript:S7773` | `src/lib/prisma.ts:377` | `getPropertyFilterQuery` | `static_plus_public_test` | `src/lib/prisma.test.ts` | yes |
| 31 | 80 | `typescript:S7773` | `src/lib/prisma.ts:502` | `getEventPropertyFilterQuery` | `static_plus_public_test` | `src/lib/prisma.test.ts` | yes |
| 32 | 80 | `typescript:S7773` | `src/lib/prisma.ts:628` | `getSessionPropertyFilterQuery` | `static_plus_public_test` | `src/lib/prisma.test.ts` | yes |
| 33 | 75 | `typescript:S2871` | `src/queries/sql/replays/getReplayDistinctIds.ts:37` | `getReplayDistinctIds` | `static_plus_public_test` | `src/queries/sql/replays/getReplayDistinctIds.test.ts` | yes |
| 34 | 70 | `typescript:S6638` | `src/tracker/index.ts:319` | `<module>` | `static_plus_public_test` | `src/tracker/index.test.ts` | no |

## Skipped Issues (Ranks 35-153)

| Rank | Severity | Type | Rule | File:Line | Skip Reason Code | Why Skipped |
| ---: | --- | --- | --- | --- | --- | --- |
| 35 | BLOCKER | VULNERABILITY | `secrets:S8215` | `prisma/migrations/01_init/migration.sql:199` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule secrets:S8215 requires human review |
| 36 | BLOCKER | VULNERABILITY | `secrets:S8215` | `src/lib/password.ts:5` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule secrets:S8215 requires human review |
| 37 | CRITICAL | BUG | `javascript:S2871` | `scripts/check-missing-messages.js:80` | `non_source_or_script` | Skipped: 'scripts/check-missing-messages.js' is outside production source roots (src/, packages/) |
| 38 | CRITICAL | BUG | `typescript:S2871` | `src/app/api/websites/[websiteId]/values/route.ts:63` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/app/api/websites/[websiteId]/values/route.ts' to guard against regressions |
| 39 | CRITICAL | BUG | `typescript:S2871` | `src/components/hooks/queries/useWebsiteListChartsQuery.ts:15` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/components/hooks/queries/useWebsiteListChartsQuery.ts' to guard against regressions |
| 40 | CRITICAL | VULNERABILITY | `typescript:S5852` | `src/lib/constants.ts:276` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule typescript:S5852 requires human review |
| 41 | CRITICAL | VULNERABILITY | `typescript:S4790` | `src/lib/crypto.ts:54` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule typescript:S4790 requires human review |
| 42 | CRITICAL | BUG | `typescript:S2871` | `src/openapi/coverage.ts:21` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/openapi/coverage.ts' to guard against regressions |
| 43 | CRITICAL | BUG | `typescript:S2871` | `src/openapi/coverage.ts:29` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/openapi/coverage.ts' to guard against regressions |
| 44 | CRITICAL | BUG | `typescript:S2871` | `src/openapi/coverage.ts:77` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/openapi/coverage.ts' to guard against regressions |
| 45 | CRITICAL | BUG | `typescript:S2871` | `src/openapi/coverage.ts:84` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/openapi/coverage.ts' to guard against regressions |
| 46 | CRITICAL | BUG | `typescript:S2871` | `src/openapi/coverage.ts:104` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/openapi/coverage.ts' to guard against regressions |
| 47 | CRITICAL | BUG | `typescript:S2871` | `src/openapi/discover.ts:111` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/openapi/discover.ts' to guard against regressions |
| 48 | CRITICAL | BUG | `typescript:S2871` | `src/openapi/discover.ts:144` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/openapi/discover.ts' to guard against regressions |
| 49 | CRITICAL | BUG | `typescript:S2871` | `src/openapi/document.ts:46` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/openapi/document.ts' to guard against regressions |
| 50 | CRITICAL | BUG | `typescript:S2871` | `tests/api/coverage/report.ts:68` | `non_source_or_script` | Skipped: 'tests/api/coverage/report.ts' is outside production source roots (src/, packages/) |
| 51 | MAJOR | VULNERABILITY | `githubactions:S7637` | `.github/workflows/cd-cloud.yml:21` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule githubactions:S7637 requires human review |
| 52 | MAJOR | VULNERABILITY | `githubactions:S7637` | `.github/workflows/cd.yml:31` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule githubactions:S7637 requires human review |
| 53 | MAJOR | VULNERABILITY | `githubactions:S7637` | `.github/workflows/cd.yml:34` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule githubactions:S7637 requires human review |
| 54 | MAJOR | VULNERABILITY | `githubactions:S7637` | `.github/workflows/cd.yml:37` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule githubactions:S7637 requires human review |
| 55 | MAJOR | VULNERABILITY | `githubactions:S7637` | `.github/workflows/cd.yml:45` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule githubactions:S7637 requires human review |
| 56 | MAJOR | VULNERABILITY | `githubactions:S7637` | `.github/workflows/cd.yml:109` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule githubactions:S7637 requires human review |
| 57 | MAJOR | VULNERABILITY | `githubactions:S7637` | `.github/workflows/cd.yml:120` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule githubactions:S7637 requires human review |
| 58 | MAJOR | VULNERABILITY | `githubactions:S7637` | `.github/workflows/ci.yml:22` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule githubactions:S7637 requires human review |
| 59 | MAJOR | VULNERABILITY | `githubactions:S6506` | `.github/workflows/gitleaks.yml:31` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule githubactions:S6506 requires human review |
| 60 | MAJOR | VULNERABILITY | `docker:S6505` | `Dockerfile:18` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule docker:S6505 requires human review |
| 61 | MAJOR | VULNERABILITY | `docker:S6505` | `Dockerfile:29` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule docker:S6505 requires human review |
| 62 | MAJOR | VULNERABILITY | `docker:S6505` | `Dockerfile:66` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule docker:S6505 requires human review |
| 63 | MAJOR | CODE_SMELL | `typescript:S8786` | `next.config.ts:33` | `non_source_or_script` | Skipped: 'next.config.ts' is outside production source roots (src/, packages/) |
| 64 | MAJOR | BUG | `typescript:S3923` | `packages/mcp/tsup.config.ts:12` | `unsupported_rule` | Skipped: rule 'typescript:S3923' has no verified Nightwatch repair contract or independent replay oracle |
| 65 | MAJOR | CODE_SMELL | `typescript:S8786` | `playwright.config.ts:33` | `non_source_or_script` | Skipped: 'playwright.config.ts' is outside production source roots (src/, packages/) |
| 66 | MAJOR | BUG | `plsql:CharVarchar` | `prisma/migrations/01_init/migration.sql:27` | `sensitive_file` | Excluded by safety policy: 'prisma/migrations/01_init/migration.sql' matches a sensitive path pattern |
| 67 | MAJOR | BUG | `javascript:S9383` | `scripts/build-geo.js:179` | `non_source_or_script` | Skipped: 'scripts/build-geo.js' is outside production source roots (src/, packages/) |
| 68 | MAJOR | BUG | `javascript:S9383` | `scripts/check-db.js:85` | `non_source_or_script` | Skipped: 'scripts/check-db.js' is outside production source roots (src/, packages/) |
| 69 | MAJOR | BUG | `javascript:S9383` | `scripts/download-country-names.js:59` | `non_source_or_script` | Skipped: 'scripts/download-country-names.js' is outside production source roots (src/, packages/) |
| 70 | MAJOR | BUG | `javascript:S9383` | `scripts/download-language-names.js:59` | `non_source_or_script` | Skipped: 'scripts/download-language-names.js' is outside production source roots (src/, packages/) |
| 71 | MAJOR | CODE_SMELL | `typescript:S8786` | `scripts/generate-api-client.ts:110` | `non_source_or_script` | Skipped: 'scripts/generate-api-client.ts' is outside production source roots (src/, packages/) |
| 72 | MAJOR | BUG | `javascript:S9383` | `scripts/postbuild.js:10` | `non_source_or_script` | Skipped: 'scripts/postbuild.js' is outside production source roots (src/, packages/) |
| 73 | MAJOR | BUG | `typescript:S9383` | `scripts/seed-data.ts:121` | `non_source_or_script` | Skipped: 'scripts/seed-data.ts' is outside production source roots (src/, packages/) |
| 74 | MAJOR | VULNERABILITY | `typescript:S2245` | `scripts/seed/generators/events.ts:133` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule typescript:S2245 requires human review |
| 75 | MAJOR | VULNERABILITY | `typescript:S2245` | `scripts/seed/generators/events.ts:164` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule typescript:S2245 requires human review |
| 76 | MAJOR | VULNERABILITY | `typescript:S2245` | `scripts/seed/generators/revenue.ts:28` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule typescript:S2245 requires human review |
| 77 | MAJOR | BUG | `typescript:S9383` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:16` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 78 | MAJOR | BUG | `typescript:S9383` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:21` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 79 | MAJOR | BUG | `typescript:S9383` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:22` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 80 | MAJOR | BUG | `typescript:S9383` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:43` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 81 | MAJOR | BUG | `typescript:S9383` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:48` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 82 | MAJOR | BUG | `typescript:S9383` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:52` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 83 | MAJOR | BUG | `typescript:S9383` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:56` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 84 | MAJOR | BUG | `typescript:S9383` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:60` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 85 | MAJOR | BUG | `typescript:S9383` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:64` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 86 | MAJOR | BUG | `typescript:S9383` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:68` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 87 | MAJOR | BUG | `typescript:S9383` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:83` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 88 | MAJOR | BUG | `typescript:S9383` | `src/app/(main)/UpdateNotice.tsx:41` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 89 | MAJOR | CODE_SMELL | `typescript:S7767` | `src/app/(main)/websites/[websiteId]/(reports)/breakdown/Breakdown.tsx:68` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/app/(main)/websites/[websiteId]/(reports)/breakdown/Breakdown.tsx' to guard against regressions |
| 90 | MAJOR | CODE_SMELL | `typescript:S6848` | `src/app/(main)/websites/[websiteId]/(reports)/journeys/Journey.tsx:217` | `unsupported_rule` | Skipped: rule 'typescript:S6848' has no verified Nightwatch repair contract or independent replay oracle |
| 91 | MAJOR | CODE_SMELL | `typescript:S6845` | `src/app/(main)/websites/[websiteId]/(reports)/journeys/Journey.tsx:233` | `unsupported_rule` | Skipped: rule 'typescript:S6845' has no verified Nightwatch repair contract or independent replay oracle |
| 92 | MAJOR | CODE_SMELL | `typescript:S7767` | `src/app/(main)/websites/[websiteId]/sessions/SessionStats.tsx:17` | `sensitive_file` | Excluded by safety policy: 'src/app/(main)/websites/[websiteId]/sessions/SessionStats.tsx' matches a sensitive path pattern |
| 93 | MAJOR | BUG | `typescript:S9383` | `src/app/(main)/websites/[websiteId]/settings/ShareEditForm.tsx:60` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 94 | MAJOR | CODE_SMELL | `typescript:S7767` | `src/app/(main)/websites/[websiteId]/WebsiteMetricsBar.tsx:71` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/app/(main)/websites/[websiteId]/WebsiteMetricsBar.tsx' to guard against regressions |
| 95 | MAJOR | CODE_SMELL | `typescript:S5254` | `src/app/layout.tsx:23` | `unsupported_rule` | Skipped: rule 'typescript:S5254' has no verified Nightwatch repair contract or independent replay oracle |
| 96 | MAJOR | BUG | `typescript:S9383` | `src/app/logout/LogoutPage.tsx:26` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 97 | MAJOR | CODE_SMELL | `typescript:S8786` | `src/components/common/Favicon.tsx:5` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/components/common/Favicon.tsx' to guard against regressions |
| 98 | MAJOR | CODE_SMELL | `typescript:S8786` | `src/components/hooks/queries/useAdsConnectionsQuery.ts:21` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/components/hooks/queries/useAdsConnectionsQuery.ts' to guard against regressions |
| 99 | MAJOR | CODE_SMELL | `typescript:S8786` | `src/components/hooks/queries/useGoogleAdsQuery.ts:61` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/components/hooks/queries/useGoogleAdsQuery.ts' to guard against regressions |
| 100 | MAJOR | CODE_SMELL | `typescript:S8786` | `src/components/hooks/queries/useSearchConsoleQuery.ts:31` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/components/hooks/queries/useSearchConsoleQuery.ts' to guard against regressions |
| 101 | MAJOR | BUG | `typescript:S9383` | `src/components/hooks/useCountryNames.ts:25` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 102 | MAJOR | BUG | `typescript:S9383` | `src/components/hooks/useLanguageNames.ts:25` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 103 | MAJOR | BUG | `typescript:S9383` | `src/components/hooks/useLocale.ts:58` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 104 | MAJOR | BUG | `typescript:S9383` | `src/components/hooks/useLocale.ts:72` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 105 | MAJOR | BUG | `typescript:S9383` | `src/components/input/LanguageMenu.tsx:18` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 106 | MAJOR | BUG | `typescript:S7727` | `src/components/metrics/ListTable.tsx:96` | `unsupported_rule` | Skipped: rule 'typescript:S7727' has no verified Nightwatch repair contract or independent replay oracle |
| 107 | MAJOR | CODE_SMELL | `typescript:S7767` | `src/components/metrics/MetricCard.tsx:55` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/components/metrics/MetricCard.tsx' to guard against regressions |
| 108 | MAJOR | CODE_SMELL | `typescript:S7767` | `src/components/metrics/MetricCard.tsx:122` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/components/metrics/MetricCard.tsx' to guard against regressions |
| 109 | MAJOR | CODE_SMELL | `typescript:S7767` | `src/components/metrics/MetricsExpandedTable.tsx:138` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/components/metrics/MetricsExpandedTable.tsx' to guard against regressions |
| 110 | MAJOR | BUG | `typescript:S6439` | `src/components/metrics/MetricsTable.tsx:83` | `unsupported_rule` | Skipped: rule 'typescript:S6439' has no verified Nightwatch repair contract or independent replay oracle |
| 111 | MAJOR | BUG | `typescript:S9383` | `src/components/modals/TwoFactorSetupModal.tsx:106` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 112 | MAJOR | BUG | `typescript:S9383` | `src/components/share/SimpleShareEditForm.tsx:50` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 113 | MAJOR | CODE_SMELL | `typescript:S8786` | `src/lib/api-key.ts:50` | `sensitive_file` | Excluded by safety policy: 'src/lib/api-key.ts' matches a sensitive path pattern |
| 114 | MAJOR | CODE_SMELL | `typescript:S8786` | `src/lib/errors/normalize.ts:14` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/lib/errors/normalize.ts' to guard against regressions |
| 115 | MAJOR | BUG | `typescript:S7727` | `src/lib/react.ts:71` | `unsupported_rule` | Skipped: rule 'typescript:S7727' has no verified Nightwatch repair contract or independent replay oracle |
| 116 | MAJOR | BUG | `typescript:S6544` | `src/lib/redis.ts:126` | `unsupported_rule` | Skipped: rule 'typescript:S6544' has no verified Nightwatch repair contract or independent replay oracle |
| 117 | MAJOR | CODE_SMELL | `typescript:S8786` | `src/openapi/coverage.ts:21` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/openapi/coverage.ts' to guard against regressions |
| 118 | MAJOR | CODE_SMELL | `typescript:S8786` | `src/openapi/infer.ts:125` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/openapi/infer.ts' to guard against regressions |
| 119 | MAJOR | CODE_SMELL | `typescript:S8786` | `src/queries/sql/revenue/getRevenueMetrics.ts:441` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/queries/sql/revenue/getRevenueMetrics.ts' to guard against regressions |
| 120 | MAJOR | BUG | `javascript:S6638` | `src/recorder/index.js:28` | `unsupported_rule` | Skipped: rule 'javascript:S6638' has no verified Nightwatch repair contract or independent replay oracle |
| 121 | MAJOR | BUG | `javascript:S9383` | `src/recorder/index.js:147` | `unsupported_rule` | Skipped: rule 'javascript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 122 | MAJOR | BUG | `javascript:S9383` | `src/recorder/index.js:281` | `unsupported_rule` | Skipped: rule 'javascript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 123 | MAJOR | BUG | `javascript:S9383` | `src/recorder/index.js:729` | `unsupported_rule` | Skipped: rule 'javascript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 124 | MAJOR | CODE_SMELL | `typescript:S8786` | `src/tracker/error-utils.ts:14` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/tracker/error-utils.ts' to guard against regressions |
| 125 | MAJOR | BUG | `typescript:S9383` | `src/tracker/index.ts:535` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 126 | MAJOR | BUG | `typescript:S9383` | `src/tracker/index.ts:733` | `unsupported_rule` | Skipped: rule 'typescript:S9383' has no verified Nightwatch repair contract or independent replay oracle |
| 127 | MAJOR | CODE_SMELL | `typescript:S8786` | `tests/api/coverage/matcher.ts:7` | `non_source_or_script` | Skipped: 'tests/api/coverage/matcher.ts' is outside production source roots (src/, packages/) |
| 128 | MINOR | VULNERABILITY | `javascript:S4036` | `scripts/check-db.js:76` | `security_or_hotspot` | Excluded by safety policy: VULNERABILITY / security-domain rule javascript:S4036 requires human review |
| 129 | MINOR | CODE_SMELL | `typescript:S7773` | `scripts/seed-data.ts:34` | `non_source_or_script` | Skipped: 'scripts/seed-data.ts' is outside production source roots (src/, packages/) |
| 130 | MINOR | CODE_SMELL | `typescript:S7773` | `scripts/seed-data.ts:35` | `non_source_or_script` | Skipped: 'scripts/seed-data.ts' is outside production source roots (src/, packages/) |
| 131 | MINOR | CODE_SMELL | `typescript:S7773` | `scripts/seed-data.ts:48` | `non_source_or_script` | Skipped: 'scripts/seed-data.ts' is outside production source roots (src/, packages/) |
| 132 | MINOR | CODE_SMELL | `typescript:S7773` | `scripts/seed-data.ts:49` | `non_source_or_script` | Skipped: 'scripts/seed-data.ts' is outside production source roots (src/, packages/) |
| 133 | MINOR | CODE_SMELL | `typescript:S7773` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:49` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/app/(main)/console/[websiteId]/TestConsolePage.tsx' to guard against regressions |
| 134 | MINOR | CODE_SMELL | `typescript:S7773` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:53` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/app/(main)/console/[websiteId]/TestConsolePage.tsx' to guard against regressions |
| 135 | MINOR | CODE_SMELL | `typescript:S7773` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:57` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/app/(main)/console/[websiteId]/TestConsolePage.tsx' to guard against regressions |
| 136 | MINOR | CODE_SMELL | `typescript:S7773` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:61` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/app/(main)/console/[websiteId]/TestConsolePage.tsx' to guard against regressions |
| 137 | MINOR | CODE_SMELL | `typescript:S7773` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:65` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/app/(main)/console/[websiteId]/TestConsolePage.tsx' to guard against regressions |
| 138 | MINOR | CODE_SMELL | `typescript:S7773` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:71` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/app/(main)/console/[websiteId]/TestConsolePage.tsx' to guard against regressions |
| 139 | MINOR | CODE_SMELL | `typescript:S7773` | `src/app/(main)/console/[websiteId]/TestConsolePage.tsx:76` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/app/(main)/console/[websiteId]/TestConsolePage.tsx' to guard against regressions |
| 140 | MINOR | CODE_SMELL | `typescript:S7773` | `src/app/(main)/websites/[websiteId]/settings/WebsiteReplaySettings.tsx:88` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/app/(main)/websites/[websiteId]/settings/WebsiteReplaySettings.tsx' to guard against regressions |
| 141 | MINOR | CODE_SMELL | `typescript:S7773` | `src/components/metrics/EventsChart.tsx:71` | `missing_public_test` | Skipped: no co-located public unit test file found for 'src/components/metrics/EventsChart.tsx' to guard against regressions |
| 142 | MINOR | CODE_SMELL | `typescript:S1313` | `src/lib/ip.ts:61` | `unsupported_rule` | Skipped: rule 'typescript:S1313' has no verified Nightwatch repair contract or independent replay oracle |
| 143 | MINOR | CODE_SMELL | `typescript:S1313` | `src/lib/ip.ts:61` | `unsupported_rule` | Skipped: rule 'typescript:S1313' has no verified Nightwatch repair contract or independent replay oracle |
| 144 | MINOR | CODE_SMELL | `typescript:S1313` | `src/lib/ip.ts:62` | `unsupported_rule` | Skipped: rule 'typescript:S1313' has no verified Nightwatch repair contract or independent replay oracle |
| 145 | MINOR | CODE_SMELL | `typescript:S1313` | `src/lib/ip.ts:62` | `unsupported_rule` | Skipped: rule 'typescript:S1313' has no verified Nightwatch repair contract or independent replay oracle |
| 146 | MINOR | CODE_SMELL | `typescript:S1313` | `src/lib/ip.ts:62` | `unsupported_rule` | Skipped: rule 'typescript:S1313' has no verified Nightwatch repair contract or independent replay oracle |
| 147 | MINOR | CODE_SMELL | `typescript:S1313` | `src/lib/ip.ts:62` | `unsupported_rule` | Skipped: rule 'typescript:S1313' has no verified Nightwatch repair contract or independent replay oracle |
| 148 | MINOR | CODE_SMELL | `typescript:S1313` | `tests/api/seed/dataset.ts:72` | `non_source_or_script` | Skipped: 'tests/api/seed/dataset.ts' is outside production source roots (src/, packages/) |
| 149 | MINOR | CODE_SMELL | `typescript:S1313` | `tests/api/seed/dataset.ts:82` | `non_source_or_script` | Skipped: 'tests/api/seed/dataset.ts' is outside production source roots (src/, packages/) |
| 150 | MINOR | CODE_SMELL | `typescript:S1313` | `tests/api/seed/dataset.ts:91` | `non_source_or_script` | Skipped: 'tests/api/seed/dataset.ts' is outside production source roots (src/, packages/) |
| 151 | MINOR | CODE_SMELL | `typescript:S1313` | `tests/api/seed/dataset.ts:100` | `non_source_or_script` | Skipped: 'tests/api/seed/dataset.ts' is outside production source roots (src/, packages/) |
| 152 | MINOR | CODE_SMELL | `typescript:S1313` | `tests/api/seed/dataset.ts:110` | `non_source_or_script` | Skipped: 'tests/api/seed/dataset.ts' is outside production source roots (src/, packages/) |
| 153 | MINOR | CODE_SMELL | `typescript:S1313` | `tests/api/seed/dataset.ts:119` | `non_source_or_script` | Skipped: 'tests/api/seed/dataset.ts' is outside production source roots (src/, packages/) |
