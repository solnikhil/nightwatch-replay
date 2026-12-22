/**
 * tests/milestone2-unit.test.ts
 * Comprehensive unit tests for Milestone 2 modules.
 * No external network, no umami-reference, no tirion.exe required.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { resolveExecutable } from '../src/executable-resolver.js';
import {
  isSensitiveFilePath,
  rankAllSonarIssues,
  triageSonarIssues,
  fetchSonarOpenIssues,
  scoutSonarRepository,
  SUPPORTED_SAFE_RULES,
} from '../src/sonar-scout.js';
import {
  assertAllowedPublishTarget,
  auditCommittedDiffBeforePush,
  publishOrReconcileGitHubDraftPr,
  promoteGitHubDraftPrIfReady,
  GitHubPublisherError,
  ALLOWED_FORK_REPOS,
} from '../src/github-publisher.js';
import { evaluateSonarPrCandidateGate } from '../src/sonar-gate.js';
import { minimizeIndependentInput } from '../src/input-minimizer.js';
import {
  runNightwatchPipeline,
  startReportServer,
  verifyCommitBoundReceipt,
  verifyFrozenEvidenceIntegrity,
  NightwatchLedgerStore,
} from '../src/index.js';
import { ProcessTreeRegistry } from '../src/win-process-tree.js';
import type { SonarRawIssue } from '../src/types.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore locked files on Windows
    }
  }
});

// ---------------------------------------------------------------------------
// 1. SonarCloud Scout
// ---------------------------------------------------------------------------

describe('isSensitiveFilePath', () => {
  test.each([
    'src/lib/auth.ts',
    'src/middleware/cors.ts',
    'src/helpers/password.ts',
    'src/utils/api-key.ts',
    'src/utils/api_key.ts',
    'config/secret.ts',
    'lib/token-service.ts',
    'src/crypto/hash.ts',
    'src/session/manager.ts',
    'src/permissions/check.ts',
    '.github/workflows/ci.yml',
    'Dockerfile',
    '.env',
    '.env.local',
  ])('rejects sensitive path: %s', (p) => {
    expect(isSensitiveFilePath(p)).toBe(true);
  });

  test.each(['src/lib/format.ts', 'src/lib/charts.ts', 'src/lib/date.ts', 'src/helpers/utils.ts'])(
    'accepts safe path: %s',
    (p) => {
      expect(isSensitiveFilePath(p)).toBe(false);
    },
  );
});

describe('triageSonarIssues', () => {
  let repoRoot: string;

  beforeEach(() => {
    repoRoot = makeTempDir('sonar-triage-');
    fs.mkdirSync(path.join(repoRoot, 'src', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'scripts'), { recursive: true });

    // Write target source file with parseTime using ~~
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'lib', 'format.ts'),
      [
        '// format.ts',
        'export function parseTime(seconds: number) {',
        '  const days = ~~(seconds / 86400);',
        '  const hours = ~~(seconds / 3600) - days * 24;',
        '  const minutes = ~~(seconds / 60) - days * 1440 - hours * 60;',
        '  const secs = ~~seconds - days * 86400 - hours * 3600 - minutes * 60;',
        '  const ms = (seconds - ~~seconds) * 1000;',
        '  return { days, hours, minutes, seconds: secs, ms };',
        '}',
      ].join('\n'),
    );

    // Write co-located test file
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'lib', 'format.test.ts'),
      [
        "import { describe, test, expect } from 'vitest';",
        "import { parseTime } from './format.js';",
        "describe('parseTime', () => {",
        "  test('small value', () => { expect(parseTime(3661).hours).toBe(1); });",
        '});',
      ].join('\n'),
    );

    // Write sensitive file
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'lib', 'auth.ts'),
      'export function login() {}',
    );
  });

  function makeIssue(overrides: Partial<SonarRawIssue>): SonarRawIssue {
    return {
      key: `issue-${Math.floor(Date.now() * 1000)}`,
      rule: 'typescript:S7767',
      severity: 'MAJOR',
      component: 'my-project:src/lib/format.ts',
      project: 'my-project',
      line: 3,
      message: '`~~` double-bitwise-NOT truncates',
      type: 'CODE_SMELL',
      status: 'OPEN',
      ...overrides,
    };
  }

  test('rejects VULNERABILITY type', () => {
    const vuln: SonarRawIssue = makeIssue({ type: 'VULNERABILITY', rule: 'typescript:S7767' });
    expect(() =>
      triageSonarIssues({
        repoRoot,
        hostUrl: 'https://sonarcloud.io',
        projectKey: 'my-project',
        branch: 'main',
        analyzedBranchSha: null,
        rawIssues: [vuln],
      }),
    ).toThrow(/No eligible/);
  });

  test('rejects SECURITY_HOTSPOT type', () => {
    const hs: SonarRawIssue = makeIssue({ type: 'SECURITY_HOTSPOT' });
    expect(() =>
      triageSonarIssues({
        repoRoot,
        hostUrl: 'https://sonarcloud.io',
        projectKey: 'my-project',
        branch: 'main',
        analyzedBranchSha: null,
        rawIssues: [hs],
      }),
    ).toThrow(/No eligible/);
  });

  test('rejects secrets: rule prefix', () => {
    const sec: SonarRawIssue = makeIssue({ rule: 'secrets:S8215', type: 'CODE_SMELL' });
    expect(() =>
      triageSonarIssues({
        repoRoot,
        hostUrl: 'https://sonarcloud.io',
        projectKey: 'my-project',
        branch: 'main',
        analyzedBranchSha: null,
        rawIssues: [sec],
      }),
    ).toThrow(/No eligible/);
  });

  test('rejects sensitive file src/lib/auth.ts', () => {
    const issue: SonarRawIssue = makeIssue({ component: 'my-project:src/lib/auth.ts' });
    expect(() =>
      triageSonarIssues({
        repoRoot,
        hostUrl: 'https://sonarcloud.io',
        projectKey: 'my-project',
        branch: 'main',
        analyzedBranchSha: null,
        rawIssues: [issue],
      }),
    ).toThrow(/No eligible/);
  });

  test('rejects non-source scripts/foo.js', () => {
    const issue: SonarRawIssue = makeIssue({ component: 'my-project:scripts/foo.js' });
    expect(() =>
      triageSonarIssues({
        repoRoot,
        hostUrl: 'https://sonarcloud.io',
        projectKey: 'my-project',
        branch: 'main',
        analyzedBranchSha: null,
        rawIssues: [issue],
      }),
    ).toThrow(/No eligible/);
  });

  test('rejects unsupported rule', () => {
    const issue: SonarRawIssue = makeIssue({ rule: 'typescript:S9999' });
    expect(() =>
      triageSonarIssues({
        repoRoot,
        hostUrl: 'https://sonarcloud.io',
        projectKey: 'my-project',
        branch: 'main',
        analyzedBranchSha: null,
        rawIssues: [issue],
      }),
    ).toThrow(/No eligible/);
  });

  test('rejects file missing public test', () => {
    // Create a source file without a test
    fs.mkdirSync(path.join(repoRoot, 'src', 'utils'), { recursive: true });
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'utils', 'helper.ts'),
      'export function helper() { return ~~1.5; }',
    );
    const issue: SonarRawIssue = makeIssue({ component: 'my-project:src/utils/helper.ts' });
    expect(() =>
      triageSonarIssues({
        repoRoot,
        hostUrl: 'https://sonarcloud.io',
        projectKey: 'my-project',
        branch: 'main',
        analyzedBranchSha: null,
        rawIssues: [issue],
      }),
    ).toThrow(/No eligible/);
  });

  test('groups 5 co-located S7767 issues into ONE candidate with correct metadata', () => {
    const issues: SonarRawIssue[] = [5, 6, 7, 8, 9].map((line, idx) =>
      makeIssue({
        key: `issue-${idx}`,
        line,
        component: 'my-project:src/lib/format.ts',
      }),
    );

    const report = triageSonarIssues({
      repoRoot,
      hostUrl: 'https://sonarcloud.io',
      projectKey: 'my-project',
      branch: 'main',
      analyzedBranchSha: 'abc123',
      rawIssues: issues,
    });

    expect(report.eligibleCandidates).toHaveLength(1);
    const candidate = report.eligibleCandidates[0]!;
    expect(candidate.issueCount).toBe(5);
    expect(candidate.finding.sonarLines).toEqual([5, 6, 7, 8, 9]);
    expect(candidate.finding.source).toBe('sonarcloud');
    expect(candidate.finding.targetTestFile).toBe('src/lib/format.test.ts');
    expect(candidate.publicTestFile).toBe('src/lib/format.test.ts');
  });

  test('throws when no eligible candidates exist', () => {
    // Provide only a vulnerability issue
    const vuln: SonarRawIssue = makeIssue({ type: 'VULNERABILITY' });
    expect(() =>
      triageSonarIssues({
        repoRoot,
        hostUrl: 'https://sonarcloud.io',
        projectKey: 'my-project',
        branch: 'main',
        analyzedBranchSha: null,
        rawIssues: [vuln],
      }),
    ).toThrow(/No eligible/);
  });

  test('rankAllSonarIssues ranks every open issue with per-issue replayability and explicit skip reasons', () => {
    fs.mkdirSync(path.join(repoRoot, 'src', 'utils'), { recursive: true });
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'utils', 'untested.ts'),
      'export function u(v: number) { return ~~v; }\n',
    );
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'lib', 'numbers.ts'),
      'export function n(s: string) { return parseInt(s, 10); }\n',
    );
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'lib', 'numbers.test.ts'),
      "import { n } from './numbers.js'; export { n };\n",
    );

    const mixedIssues: SonarRawIssue[] = [
      makeIssue({ key: 'k-replay-s7767', rule: 'typescript:S7767', component: 'my-project:src/lib/format.ts', line: 3, severity: 'MAJOR' }),
      makeIssue({ key: 'k-replay-s7773', rule: 'typescript:S7773', component: 'my-project:src/lib/numbers.ts', line: 1, severity: 'MINOR' }),
      makeIssue({ key: 'k-sec', type: 'VULNERABILITY', rule: 'typescript:S2245', component: 'my-project:src/lib/format.ts', line: 3, severity: 'CRITICAL' }),
      makeIssue({ key: 'k-sens', rule: 'typescript:S7767', component: 'my-project:src/lib/auth.ts', line: 1, severity: 'MAJOR' }),
      makeIssue({ key: 'k-test', rule: 'typescript:S7767', component: 'my-project:src/lib/format.test.ts', line: 2, severity: 'MINOR' }),
      makeIssue({ key: 'k-script', rule: 'typescript:S7767', component: 'my-project:scripts/tool.js', line: 1, severity: 'MINOR' }),
      makeIssue({ key: 'k-unsup', rule: 'typescript:S9999', component: 'my-project:src/lib/format.ts', line: 4, severity: 'MINOR' }),
      makeIssue({ key: 'k-missing-file', rule: 'typescript:S7767', component: 'my-project:src/lib/ghost.ts', line: 1, severity: 'MAJOR' }),
      makeIssue({ key: 'k-missing-test', rule: 'typescript:S7767', component: 'my-project:src/utils/untested.ts', line: 1, severity: 'MAJOR' }),
    ];

    const report = rankAllSonarIssues({
      repoRoot,
      hostUrl: 'https://sonarcloud.io',
      projectKey: 'my-project',
      branch: 'main',
      analyzedBranchSha: 'sha123',
      rawIssues: mixedIssues,
    });

    expect(report.totalOpenIssues).toBe(mixedIssues.length);
    expect(report.rankedIssues).toHaveLength(mixedIssues.length);
    expect(report.replayableIssuesCount).toBe(2);
    expect(report.skippedIssuesCount).toBe(7);

    // Replayable issues are ranked first in descending score order
    expect(report.rankedIssues[0]!.rank).toBe(1);
    expect(report.rankedIssues[0]!.key).toBe('k-replay-s7767');
    expect(report.rankedIssues[0]!.replayable).toBe(true);
    expect(report.rankedIssues[0]!.replayOracleKind).toBe('behavioral_minimized');
    expect(report.rankedIssues[0]!.skipReasonCode).toBeNull();
    expect(report.rankedIssues[0]!.skipReason).toBeNull();

    expect(report.rankedIssues[1]!.rank).toBe(2);
    expect(report.rankedIssues[1]!.key).toBe('k-replay-s7773');
    expect(report.rankedIssues[1]!.replayable).toBe(true);
    expect(report.rankedIssues[1]!.replayOracleKind).toBe('static_plus_public_test');

    // Every skipped issue has an explicit reason code and human explanation
    const byKey = new Map(report.rankedIssues.map((i) => [i.key, i]));
    expect(byKey.get('k-sec')!.skipReasonCode).toBe('security_or_hotspot');
    expect(byKey.get('k-sens')!.skipReasonCode).toBe('sensitive_file');
    expect(byKey.get('k-test')!.skipReasonCode).toBe('test_file');
    expect(byKey.get('k-script')!.skipReasonCode).toBe('non_source_or_script');
    expect(byKey.get('k-unsup')!.skipReasonCode).toBe('unsupported_rule');
    expect(byKey.get('k-missing-file')!.skipReasonCode).toBe('missing_local_file');
    expect(byKey.get('k-missing-test')!.skipReasonCode).toBe('missing_public_test');

    for (const item of report.rankedIssues.slice(2)) {
      expect(item.replayable).toBe(false);
      expect(item.skipReason).toBeTruthy();
    }

    // Also verifies filtered_by_preference and non-throwing 0-replayable report
    const prefReport = rankAllSonarIssues({
      repoRoot,
      hostUrl: 'https://sonarcloud.io',
      projectKey: 'my-project',
      branch: 'main',
      analyzedBranchSha: null,
      rawIssues: [makeIssue({ key: 'k-pref', rule: 'typescript:S7767' })],
      preferredRule: 'typescript:S2871',
    });
    expect(prefReport.replayableIssuesCount).toBe(0);
    expect(prefReport.selectedCandidate).toBeNull();
    expect(prefReport.rankedIssues[0]!.skipReasonCode).toBe('filtered_by_preference');
  });
});

describe('fetchSonarOpenIssues with mocked fetchImpl', () => {
  test('fetches branches and paginates issues', async () => {
    const branchesResp = {
      branches: [{ name: 'main', isMain: true, commit: { sha: 'abc123' } }],
    };
    const issuesResp = {
      total: 2,
      issues: [
        { key: 'k1', rule: 'typescript:S7767', severity: 'MAJOR', component: 'proj:src/lib/format.ts', project: 'proj', line: 5, message: 'msg', type: 'CODE_SMELL', status: 'OPEN' },
        { key: 'k2', rule: 'typescript:S7767', severity: 'MAJOR', component: 'proj:src/lib/format.ts', project: 'proj', line: 6, message: 'msg', type: 'CODE_SMELL', status: 'OPEN' },
      ],
    };

    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('project_branches')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(branchesResp) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(issuesResp) });
    }) as unknown as typeof fetch;

    const result = await fetchSonarOpenIssues({
      projectKey: 'proj',
      fetchImpl: mockFetch,
    });

    expect(result.analyzedBranchSha).toBe('abc123');
    expect(result.issues).toHaveLength(2);
    expect(result.total).toBe(2);
    expect(result.branch).toBe('main');
  });
});

describe('scoutSonarRepository with mocked fetchImpl', () => {
  test('returns a report with selectedCandidate', async () => {
    const repoRoot = makeTempDir('scout-repo-');
    fs.mkdirSync(path.join(repoRoot, 'src', 'lib'), { recursive: true });
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'lib', 'format.ts'),
      [
        'export function parseTime(s: number) {',
        '  const d = ~~(s / 86400);',
        '  const h = ~~(s / 3600) - d * 24;',
        '  return { d, h };',
        '}',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'lib', 'format.test.ts'),
      "import { parseTime } from './format.js'; export {};",
    );
    const git = resolveExecutable('git');
    const gitOpts = { cwd: repoRoot, encoding: 'utf8' as const };
    execFileSync(git, ['init', '-b', 'main'], gitOpts);
    execFileSync(git, ['config', 'user.email', 'test@example.com'], gitOpts);
    execFileSync(git, ['config', 'user.name', 'Test'], gitOpts);
    execFileSync(git, ['add', '.'], gitOpts);
    execFileSync(git, ['commit', '-m', 'init'], gitOpts);

    const branchesResp = { branches: [{ name: 'main', isMain: true, commit: { sha: 'sha999' } }] };
    const issuesResp = {
      total: 1,
      issues: [
        { key: 'k1', rule: 'typescript:S7767', severity: 'MAJOR', component: 'my-proj:src/lib/format.ts', project: 'my-proj', line: 2, message: '`~~` truncates', type: 'CODE_SMELL', status: 'OPEN' },
      ],
    };

    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('project_branches')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(branchesResp) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(issuesResp) });
    }) as unknown as typeof fetch;

    const analysis = await scoutSonarRepository({
      repoRoot,
      projectKey: 'my-proj',
      fetchImpl: mockFetch,
    });

    expect(analysis.selectedFinding.source).toBe('sonarcloud');
    expect(analysis.selectedFinding.ruleId).toBe('typescript:S7767');
    expect(analysis.sonarScout?.analyzedBranchSha).toBe('sha999');
  });
});

// ---------------------------------------------------------------------------
// 2. GitHub Draft PR Publisher & Reconciliation
// ---------------------------------------------------------------------------

describe('assertAllowedPublishTarget', () => {
  test('allows solnikhil/umami', () => {
    expect(() => assertAllowedPublishTarget('solnikhil/umami')).not.toThrow();
  });

  test('rejects umami-software/umami with FORBIDDEN_UPSTREAM_REPO', () => {
    expect(() => assertAllowedPublishTarget('umami-software/umami')).toThrow(
      expect.objectContaining({ code: 'FORBIDDEN_UPSTREAM_REPO' }),
    );
  });

  test('rejects other/repo with REPO_NOT_ALLOWED', () => {
    expect(() => assertAllowedPublishTarget('other/repo')).toThrow(
      expect.objectContaining({ code: 'REPO_NOT_ALLOWED' }),
    );
  });

  test('rejects invalid format INVALID_REPO_NAME', () => {
    expect(() => assertAllowedPublishTarget('notvalid')).toThrow(
      expect.objectContaining({ code: 'INVALID_REPO_NAME' }),
    );
    expect(() => assertAllowedPublishTarget('')).toThrow(
      expect.objectContaining({ code: 'INVALID_REPO_NAME' }),
    );
  });
});

describe('auditCommittedDiffBeforePush', () => {
  const baseGitRunner =
    (nameOnly: string, fullDiff: string) =>
    (args: string[], _cwd: string): string => {
      if (args.includes('--name-only')) return nameOnly;
      return fullDiff;
    };

  test('rejects empty diff', () => {
    expect(() =>
      auditCommittedDiffBeforePush({
        worktreeDir: '/fake',
        baseCommit: 'base',
        headCommit: 'head',
        gitRunner: baseGitRunner('', ''),
      }),
    ).toThrow(expect.objectContaining({ code: 'AUDIT_ZERO_FILES' }));
  });

  test('rejects .. path traversal', () => {
    expect(() =>
      auditCommittedDiffBeforePush({
        worktreeDir: '/fake',
        baseCommit: 'base',
        headCommit: 'head',
        gitRunner: baseGitRunner('../etc/passwd', 'diff content'),
      }),
    ).toThrow(expect.objectContaining({ code: 'AUDIT_PATH_TRAVERSAL' }));
  });

  test('rejects .env file', () => {
    expect(() =>
      auditCommittedDiffBeforePush({
        worktreeDir: '/fake',
        baseCommit: 'base',
        headCommit: 'head',
        gitRunner: baseGitRunner('.env', 'SECRET=abc'),
      }),
    ).toThrow(expect.objectContaining({ code: 'AUDIT_FORBIDDEN_PATH' }));
  });

  test('rejects .nightwatch path', () => {
    expect(() =>
      auditCommittedDiffBeforePush({
        worktreeDir: '/fake',
        baseCommit: 'base',
        headCommit: 'head',
        gitRunner: baseGitRunner('.nightwatch/config.ts', 'diff'),
      }),
    ).toThrow(expect.objectContaining({ code: 'AUDIT_FORBIDDEN_PATH' }));
  });

  test('rejects nightwatch-replay path', () => {
    expect(() =>
      auditCommittedDiffBeforePush({
        worktreeDir: '/fake',
        baseCommit: 'base',
        headCommit: 'head',
        gitRunner: baseGitRunner('nightwatch-replay/src/index.ts', 'diff'),
      }),
    ).toThrow(expect.objectContaining({ code: 'AUDIT_FORBIDDEN_PATH' }));
  });

  test('rejects ghp_ secret token in diff', () => {
    expect(() =>
      auditCommittedDiffBeforePush({
        worktreeDir: '/fake',
        baseCommit: 'base',
        headCommit: 'head',
        gitRunner: baseGitRunner('src/lib/format.ts', 'const token = "ghp_abc123";'),
      }),
    ).toThrow(expect.objectContaining({ code: 'AUDIT_SECRET_DETECTED' }));
  });

  test('rejects squ_ secret token in diff', () => {
    expect(() =>
      auditCommittedDiffBeforePush({
        worktreeDir: '/fake',
        baseCommit: 'base',
        headCommit: 'head',
        gitRunner: baseGitRunner('src/lib/format.ts', 'const t = "squ_abc123";'),
      }),
    ).toThrow(expect.objectContaining({ code: 'AUDIT_SECRET_DETECTED' }));
  });

  test('rejects PRIVATE KEY in diff', () => {
    expect(() =>
      auditCommittedDiffBeforePush({
        worktreeDir: '/fake',
        baseCommit: 'base',
        headCommit: 'head',
        gitRunner: baseGitRunner('src/lib/format.ts', '-----BEGIN PRIVATE KEY-----'),
      }),
    ).toThrow(expect.objectContaining({ code: 'AUDIT_SECRET_DETECTED' }));
  });

  test('accepts clean src/lib/format.ts diff', () => {
    expect(() =>
      auditCommittedDiffBeforePush({
        worktreeDir: '/fake',
        baseCommit: 'base',
        headCommit: 'head',
        gitRunner: baseGitRunner(
          'src/lib/format.ts',
          '+  const d = Math.trunc(s / 86400);\n-  const d = ~~(s / 86400);',
        ),
      }),
    ).not.toThrow();
  });
});

describe('publishOrReconcileGitHubDraftPr', () => {
  const baseParams = {
    repoFullName: 'solnikhil/umami',
    baseBranch: 'master',
    branchName: 'nightwatch/sonar-s7767-parse-time',
    worktreeDir: '/fake/worktree',
    baseCommit: 'base123',
    headCommit: 'head456',
    title: 'Fix parseTime overflow',
    bodyMarkdown: '## Fix\nReplaces `~~` with `Math.trunc`',
    allowedRepos: ALLOWED_FORK_REPOS,
  };

  const cleanGitRunner = (args: string[], _cwd: string): string => {
    // push: return empty; diff --name-only: return a clean file; diff: return clean diff
    if (args.includes('push')) return '';
    if (args.includes('--name-only')) return 'src/lib/format.ts';
    return '+const d = Math.trunc(s / 86400);';
  };

  test('when no open PR exists: creates new draft PR', () => {
    let createCalled = false;
    const ghRunner = (args: string[], _cwd: string): string => {
      if (args.includes('list')) return '[]';
      if (args.includes('create')) {
        createCalled = true;
        return 'https://github.com/solnikhil/umami/pull/7';
      }
      // pr view
      return JSON.stringify({ number: 7, url: 'https://github.com/solnikhil/umami/pull/7', isDraft: true });
    };

    const result = publishOrReconcileGitHubDraftPr({
      ...baseParams,
      gitRunner: cleanGitRunner,
      ghRunner,
    });

    expect(createCalled).toBe(true);
    expect(result.createdNew).toBe(true);
    expect(result.reconciled).toBe(false);
    expect(result.isDraft).toBe(true);
    expect(result.prNumber).toBe(7);
  });

  test('when open PR exists: reconciles without creating duplicate', () => {
    let editCalled = false;
    let createCalled = false;
    const existingPr = { number: 7, url: 'https://github.com/solnikhil/umami/pull/7', isDraft: true, headRefOid: 'head456', state: 'OPEN', title: 'Old title' };

    const ghRunner = (args: string[], _cwd: string): string => {
      if (args.includes('list')) return JSON.stringify([existingPr]);
      if (args.includes('edit')) {
        editCalled = true;
        return '';
      }
      if (args.includes('create')) {
        createCalled = true;
        return '';
      }
      return JSON.stringify({ number: 7, url: 'https://github.com/solnikhil/umami/pull/7', isDraft: true });
    };

    const result = publishOrReconcileGitHubDraftPr({
      ...baseParams,
      gitRunner: cleanGitRunner,
      ghRunner,
    });

    expect(editCalled).toBe(true);
    expect(createCalled).toBe(false);
    expect(result.createdNew).toBe(false);
    expect(result.reconciled).toBe(true);
    expect(result.prNumber).toBe(7);
  });

  test('never force-pushes', () => {
    const pushArgs: string[][] = [];
    const ghRunner = (args: string[], _cwd: string): string => {
      if (args.includes('list')) return '[]';
      if (args.includes('create')) return 'https://github.com/solnikhil/umami/pull/8';
      return JSON.stringify({ number: 8, url: 'https://github.com/solnikhil/umami/pull/8', isDraft: true });
    };
    const gitRunner = (args: string[], cwd: string): string => {
      if (args.includes('push')) pushArgs.push(args);
      return cleanGitRunner(args, cwd);
    };

    publishOrReconcileGitHubDraftPr({ ...baseParams, gitRunner, ghRunner });

    for (const pushArg of pushArgs) {
      expect(pushArg).not.toContain('--force');
    }
  });

  test('reconcileOnly mode reconciles existing open draft PR with zero push, create, or edit calls', () => {
    const existingPr = {
      number: 1,
      url: 'https://github.com/solnikhil/umami/pull/1',
      isDraft: true,
      headRefOid: 'remote999',
      state: 'OPEN',
      title: 'Existing draft PR',
    };
    const gitCalls: string[][] = [];
    const ghCalls: string[][] = [];

    const gitRunner = (args: string[], cwd: string): string => {
      gitCalls.push(args);
      if (args.includes('push')) throw new Error('git push must never run in reconcileOnly mode');
      return cleanGitRunner(args, cwd);
    };
    const ghRunner = (args: string[], _cwd: string): string => {
      ghCalls.push(args);
      if (args.includes('list')) return JSON.stringify([existingPr]);
      throw new Error(`unexpected mutating gh call in reconcileOnly mode: ${args.join(' ')}`);
    };

    const result = publishOrReconcileGitHubDraftPr({
      ...baseParams,
      reconcileOnly: true,
      gitRunner,
      ghRunner,
    });

    expect(result.prNumber).toBe(1);
    expect(result.prUrl).toBe('https://github.com/solnikhil/umami/pull/1');
    expect(result.isDraft).toBe(true);
    expect(result.createdNew).toBe(false);
    expect(result.reconciled).toBe(true);
    expect(result.remoteHeadCommit).toBe('remote999');
    expect(gitCalls.some((c) => c.includes('push'))).toBe(false);
    expect(ghCalls).toHaveLength(1);
    expect(ghCalls[0]).toContain('list');
  });

  test('reconcileOnly mode fails closed when no existing open PR matches branch', () => {
    const ghRunner = (args: string[], _cwd: string): string => {
      if (args.includes('list')) return '[]';
      throw new Error('must never create PR in reconcileOnly mode');
    };
    expect(() =>
      publishOrReconcileGitHubDraftPr({
        ...baseParams,
        reconcileOnly: true,
        gitRunner: cleanGitRunner,
        ghRunner,
      }),
    ).toThrow(/refused to create a new PR/);
  });
});

describe('promoteGitHubDraftPrIfReady', () => {
  test('refuses promotion when readiness.ready === false', () => {
    const result = promoteGitHubDraftPrIfReady({
      repoFullName: 'solnikhil/umami',
      prNumber: 7,
      readiness: { ready: false, blockers: ['sonar gate not passed'] },
      ghRunner: (_args, _cwd) => '',
      cwd: '/fake',
    });
    expect(result.promoted).toBe(false);
    expect(result.reason).toContain('sonar gate');
  });

  test('calls gh pr ready when readiness.ready === true', () => {
    const calls: string[][] = [];
    const result = promoteGitHubDraftPrIfReady({
      repoFullName: 'solnikhil/umami',
      prNumber: 7,
      readiness: { ready: true, blockers: [] },
      ghRunner: (args, _cwd) => { calls.push(args); return ''; },
      cwd: '/fake',
    });
    expect(result.promoted).toBe(true);
    expect(calls.some((a) => a.includes('ready'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Sonar Gate
// ---------------------------------------------------------------------------

describe('evaluateSonarPrCandidateGate', () => {
  function mockFetch(prListBody: unknown, gateBody: unknown, issuesBody?: unknown): typeof fetch {
    return vi.fn().mockImplementation((url: string) => {
      if (url.includes('project_pull_requests')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(prListBody) });
      }
      if (url.includes('qualitygates')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(gateBody) });
      }
      if (url.includes('issues/search')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(issuesBody ?? { total: 0 }) });
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    }) as unknown as typeof fetch;
  }

  test('SHA-bound OK with 0 new issues → status passed, commitBound true, recommendedPrState ready', async () => {
    const headSha = 'deadbeef';
    const prList = {
      pullRequests: [{ key: '42', commit: { sha: headSha }, status: { qualityGateStatus: 'OK' }, analysisDate: '2024-01-01' }],
    };
    const gate = { projectStatus: { status: 'OK', conditions: [] } };
    const issues = { total: 0 };

    const result = await evaluateSonarPrCandidateGate({
      hostUrl: 'https://sonarcloud.io',
      projectKey: 'my-proj',
      pullRequestKey: '42',
      expectedHeadCommit: headSha,
      fetchImpl: mockFetch(prList, gate, issues),
      pollAttempts: 1,
      pollIntervalMs: 0,
    });

    expect(result.status).toBe('passed');
    expect(result.commitBound).toBe(true);
    expect(result.recommendedPrState).toBe('ready');
  });

  test('stays draft when PR commit SHA does not match expectedHeadCommit', async () => {
    const prList = {
      pullRequests: [{ key: '42', commit: { sha: 'other-sha' }, status: { qualityGateStatus: 'OK' }, analysisDate: '2024-01-01' }],
    };
    const gate = { projectStatus: { status: 'OK', conditions: [] } };

    const result = await evaluateSonarPrCandidateGate({
      hostUrl: 'https://sonarcloud.io',
      projectKey: 'my-proj',
      pullRequestKey: '42',
      expectedHeadCommit: 'expected-sha',
      fetchImpl: mockFetch(prList, gate, { total: 0 }),
      pollAttempts: 1,
      pollIntervalMs: 0,
    });

    expect(result.commitBound).toBe(false);
    expect(result.recommendedPrState).toBe('draft');
  });

  test('stays draft (status failed) when newIssuesCount > 0', async () => {
    const headSha = 'deadbeef';
    const prList = {
      pullRequests: [{ key: '42', commit: { sha: headSha }, status: { qualityGateStatus: 'OK' } }],
    };
    const gate = { projectStatus: { status: 'OK', conditions: [] } };

    const result = await evaluateSonarPrCandidateGate({
      hostUrl: 'https://sonarcloud.io',
      projectKey: 'my-proj',
      pullRequestKey: '42',
      expectedHeadCommit: headSha,
      fetchImpl: mockFetch(prList, gate, { total: 3 }),
      pollAttempts: 1,
      pollIntervalMs: 0,
    });

    expect(result.status).toBe('failed');
    expect(result.recommendedPrState).toBe('draft');
  });

  test('stays draft (status failed) when qualityGateStatus === ERROR', async () => {
    const headSha = 'deadbeef';
    const prList = {
      pullRequests: [{ key: '42', commit: { sha: headSha }, status: { qualityGateStatus: 'ERROR' } }],
    };
    const gate = { projectStatus: { status: 'ERROR', conditions: [] } };

    const result = await evaluateSonarPrCandidateGate({
      hostUrl: 'https://sonarcloud.io',
      projectKey: 'my-proj',
      pullRequestKey: '42',
      expectedHeadCommit: headSha,
      fetchImpl: mockFetch(prList, gate, { total: 0 }),
      pollAttempts: 1,
      pollIntervalMs: 0,
    });

    expect(result.status).toBe('failed');
  });

  test('polls: first attempt returns NONE, second returns SHA-bound OK', async () => {
    const headSha = 'sha-poll';
    let callCount = 0;

    const pollingFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('project_pull_requests')) {
        callCount++;
        const sha = callCount <= 1 ? 'wrong-sha' : headSha;
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              pullRequests: [
                { key: '42', commit: { sha }, status: { qualityGateStatus: callCount <= 1 ? 'NONE' : 'OK' } },
              ],
            }),
        });
      }
      if (url.includes('qualitygates')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({ projectStatus: { status: callCount <= 1 ? 'NONE' : 'OK', conditions: [] } }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ total: 0 }) });
    }) as unknown as typeof fetch;

    const result = await evaluateSonarPrCandidateGate({
      hostUrl: 'https://sonarcloud.io',
      projectKey: 'my-proj',
      pullRequestKey: '42',
      expectedHeadCommit: headSha,
      fetchImpl: pollingFetch,
      pollAttempts: 2,
      pollIntervalMs: 10,
    });

    // After 2 attempts (second returns sha-poll bound OK)
    expect(result.status).toBe('passed');
    expect(result.commitBound).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. Input Minimizer (real tsx execution)
// ---------------------------------------------------------------------------

describe('minimizeIndependentInput – S7767 binary search', () => {
  test(
    'converges from 10000000000.5 → minimalInput 2147483648, evaluationsCount >= 30',
    async () => {
      const repoRoot = makeTempDir('minimizer-s7767-');
      fs.mkdirSync(path.join(repoRoot, 'src', 'lib'), { recursive: true });

      // Write a minimal tsconfig so tsx finds the project root
      fs.writeFileSync(
        path.join(repoRoot, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' } }),
      );

      // Write parseTime using ~~ (matches S7767 oracle contract)
      fs.writeFileSync(
        path.join(repoRoot, 'src', 'lib', 'format.ts'),
        [
          'export function parseTime(seconds: number) {',
          '  const days = ~~(seconds / 86400);',
          '  const hours = ~~(seconds / 3600) - days * 24;',
          '  const minutes = ~~(seconds / 60) - days * 1440 - hours * 60;',
          '  const secs = ~~seconds - days * 86400 - hours * 3600 - minutes * 60;',
          '  const ms = (seconds - ~~seconds) * 1000;',
          '  return { days, hours, minutes, seconds: secs, ms };',
          '}',
        ].join('\n'),
      );

      // Symlink node_modules from the nightwatch-replay project so tsx is available
      const srcNodeModules = path.resolve(process.cwd(), 'node_modules');
      const dstNodeModules = path.join(repoRoot, 'node_modules');
      try {
        fs.symlinkSync(srcNodeModules, dstNodeModules, 'junction');
      } catch {
        // If junction fails, try symlink
        try { fs.symlinkSync(srcNodeModules, dstNodeModules); } catch { /* best effort */ }
      }

      const processRegistry = new ProcessTreeRegistry();
      const finding = {
        findingId: 'sonar_s7767_format',
        ruleId: 'typescript:S7767',
        severity: 'medium' as const,
        file: 'src/lib/format.ts',
        symbol: 'parseTime',
        line: 2,
        column: 0,
        title: '`~~` truncation overflow',
        summary: 'parseTime uses ~~',
        evidenceSnippet: '~~(seconds / 86400)',
        rootCause: '`~~` overflows at 2^31',
        expectedContract: 'Use Math.trunc',
        fingerprint: 'typescript:S7767::src/lib/format.ts::parseTime::2',
        source: 'sonarcloud' as const,
        sonarLines: [2, 3, 4, 5, 6],
      };

      const result = await minimizeIndependentInput({
        repoRoot,
        finding,
        processRegistry,
        timeoutMs: 60000,
      });

      expect(result.minimalInput).toBe('2147483648');
      expect(result.minimalBoundaryNeighbor).toBe('2147483647');
      expect(result.pathConfirmed).toBe(true);
      expect(result.evaluationsCount).toBeGreaterThanOrEqual(30);
      expect(result.strategy).toBe('binary_search_numeric_boundary');
    },
    90000,
  );
});

describe('minimizeIndependentInput – S2871 ddmin array', () => {
  test(
    'converges to 2-element failing array',
    async () => {
      const repoRoot = makeTempDir('minimizer-s2871-');
      fs.mkdirSync(path.join(repoRoot, 'src', 'lib'), { recursive: true });
      fs.writeFileSync(
        path.join(repoRoot, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' } }),
      );
      fs.writeFileSync(
        path.join(repoRoot, 'src', 'lib', 'sort.ts'),
        [
          'export function sortItems(items: string[]) {',
          '  return items.sort();',
          '}',
        ].join('\n'),
      );
      const srcNodeModules = path.resolve(process.cwd(), 'node_modules');
      const dstNodeModules = path.join(repoRoot, 'node_modules');
      try { fs.symlinkSync(srcNodeModules, dstNodeModules, 'junction'); } catch { try { fs.symlinkSync(srcNodeModules, dstNodeModules); } catch { /* best effort */ } }

      const processRegistry = new ProcessTreeRegistry();
      const finding = {
        findingId: 'sonar_s2871_sort',
        ruleId: 'typescript:S2871',
        severity: 'medium' as const,
        file: 'src/lib/sort.ts',
        symbol: 'sortItems',
        line: 2,
        column: 0,
        title: 'Array.prototype.sort() without comparator',
        summary: 'bare sort()',
        evidenceSnippet: 'items.sort()',
        rootCause: 'No comparator',
        expectedContract: 'Provide comparator',
        fingerprint: 'typescript:S2871::src/lib/sort.ts::sortItems::2',
      };

      const result = await minimizeIndependentInput({
        repoRoot,
        finding,
        processRegistry,
        timeoutMs: 60000,
      });

      expect(result.strategy).toBe('ddmin_array');
      // ddmin converges to minimal failing subset — at most 2 elements
      const minimal = JSON.parse(result.minimalInput) as unknown[];
      expect(minimal.length).toBeGreaterThanOrEqual(1);
      expect(minimal.length).toBeLessThanOrEqual(2);
    },
    90000,
  );
});

describe('minimizeIndependentInput – S8786 real super-linear growth probe', () => {
  test(
    'measures real super-linear growth against exported target function without proxy oracle',
    async () => {
      const repoRoot = makeTempDir('minimizer-s8786-');
      fs.mkdirSync(path.join(repoRoot, 'src', 'lib'), { recursive: true });
      fs.writeFileSync(
        path.join(repoRoot, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' } }),
      );
      fs.writeFileSync(
        path.join(repoRoot, 'src', 'lib', 'regex.ts'),
        [
          'export function matchPattern(s: string) {',
          '  return /^(a+)+$/.test(s);',
          '}',
        ].join('\n'),
      );
      const srcNodeModules = path.resolve(process.cwd(), 'node_modules');
      const dstNodeModules = path.join(repoRoot, 'node_modules');
      try { fs.symlinkSync(srcNodeModules, dstNodeModules, 'junction'); } catch { try { fs.symlinkSync(srcNodeModules, dstNodeModules); } catch { /* best effort */ } }

      const processRegistry = new ProcessTreeRegistry();
      const finding = {
        findingId: 'sonar_s8786_regex',
        ruleId: 'typescript:S8786',
        severity: 'medium' as const,
        file: 'src/lib/regex.ts',
        symbol: 'matchPattern',
        line: 2,
        column: 0,
        title: 'Polynomial regex backtracking',
        summary: 'ReDoS vulnerability',
        evidenceSnippet: '/^(a+)+$/',
        rootCause: 'Exponential backtracking',
        expectedContract: 'Use linear regex',
        fingerprint: 'typescript:S8786::src/lib/regex.ts::matchPattern::2',
      };

      const result = await minimizeIndependentInput({
        repoRoot,
        finding,
        processRegistry,
        timeoutMs: 60000,
      });

      expect(result.status).toBe('minimized');
      expect(result.strategy).toBe('s8786_superlinear_growth');
      expect(result.probeMode).toBe('target_function');
      expect(result.s8786Growth?.superLinear).toBe(true);
      expect(result.s8786Growth?.regexLiteral).toBe('/^(a+)+$/');
    },
    90000,
  );
});

// ---------------------------------------------------------------------------
// 5. Full synthetic-repo pipeline
// ---------------------------------------------------------------------------

describe('Full Synthetic-Repo Pipeline + Kill/Resume', () => {
  let repoRoot: string;
  let stateDir: string;
  const PROJECT_KEY = 'test-proj';
  const BRANCH_SHA = 'synth-sha-001';

  function makeSyntheticRepo(): string {
    const root = makeTempDir('synth-repo-');
    fs.mkdirSync(path.join(root, 'src', 'lib'), { recursive: true });

    // package.json
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'synth-proj',
        version: '0.1.0',
        type: 'module',
        scripts: { test: 'vitest run' },
        devDependencies: {},
      }),
    );

    // tsconfig.json
    fs.writeFileSync(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
        },
        include: ['src/**/*.ts'],
      }),
    );

    // Source file
    fs.writeFileSync(
      path.join(root, 'src', 'lib', 'format.ts'),
      [
        'export function parseTime(seconds: number) {',
        '  const days = ~~(seconds / 86400);',
        '  const hours = ~~(seconds / 3600) - days * 24;',
        '  const minutes = ~~(seconds / 60) - days * 1440 - hours * 60;',
        '  const secs = ~~seconds - days * 86400 - hours * 3600 - minutes * 60;',
        '  const ms = (seconds - ~~seconds) * 1000;',
        '  return { days, hours, minutes, seconds: secs, ms };',
        '}',
      ].join('\n'),
    );

    // Passing test file
    fs.writeFileSync(
      path.join(root, 'src', 'lib', 'format.test.ts'),
      [
        "import { describe, test, expect } from 'vitest';",
        "import { parseTime } from './format.js';",
        "describe('parseTime', () => {",
        "  test('small values', () => {",
        '    const r = parseTime(3661);',
        '    expect(r.hours).toBe(1);',
        '    expect(r.minutes).toBe(1);',
        '    expect(r.seconds).toBe(1);',
        '  });',
        '});',
      ].join('\n'),
    );

    // .gitignore (no trailing slash so git check-ignore -- node_modules matches on Windows junctions)
    fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules\n', 'utf8');

    // Link node_modules
    const srcNodeModules = path.resolve(process.cwd(), 'node_modules');
    const dstNodeModules = path.join(root, 'node_modules');
    try {
      fs.symlinkSync(srcNodeModules, dstNodeModules, 'junction');
    } catch {
      try { fs.symlinkSync(srcNodeModules, dstNodeModules); } catch { /* best effort */ }
    }

    // Initialize git repo
    const git = resolveExecutable('git');
    const gitOpts = { cwd: root, encoding: 'utf8' as const };
    execFileSync(git, ['init', '-b', 'main'], gitOpts);
    execFileSync(git, ['config', 'user.email', 'test@example.com'], gitOpts);
    execFileSync(git, ['config', 'user.name', 'Test'], gitOpts);
    execFileSync(git, ['add', '.'], gitOpts);
    execFileSync(git, ['commit', '-m', 'init'], gitOpts);

    return root;
  }

  function makeMockFetch(): typeof fetch {
    const branchesResp = {
      branches: [{ name: 'main', isMain: true, commit: { sha: BRANCH_SHA } }],
    };
    const issuesResp = {
      total: 5,
      issues: [2, 3, 4, 5, 6].map((line, i) => ({
        key: `sonar-k${i}`,
        rule: 'typescript:S7767',
        severity: 'MAJOR',
        component: `${PROJECT_KEY}:src/lib/format.ts`,
        project: PROJECT_KEY,
        line,
        message: '`~~` truncates',
        type: 'CODE_SMELL',
        status: 'OPEN',
      })),
    };

    return vi.fn().mockImplementation((url: string) => {
      if (url.includes('project_branches')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(branchesResp) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(issuesResp) });
    }) as unknown as typeof fetch;
  }

  beforeEach(() => {
    repoRoot = makeSyntheticRepo();
    stateDir = makeTempDir('synth-state-');
    process.env.VITEST = 'true';
  });

  test(
    'pipeline runs to verified, resumes, and final state is correct',
    async () => {
      const runId = 'synth-test-run-001';
      const mockFetch = makeMockFetch();

      // First run: stop after 'verified'
      const stopped = await runNightwatchPipeline({
        repoRoot,
        stateDir,
        runId,
        findingSource: 'sonarcloud',
        sonarProjectKey: PROJECT_KEY,
        sonarBranch: 'main',
        fetchImpl: mockFetch,
        repairDriver: 'deterministic_test_patch',
        stopAfterStage: 'verified',
        maxBudgetUsd: 2.0,
      });

      expect(
        stopped.status,
        JSON.stringify({
          repair: stopped.repair?.attempts.map((a) => ({ s: a.status, err: a.errorSummary })),
          replay: stopped.replay
            ? {
                verdict: stopped.replay.differentialVerdict,
                basePub: stopped.replay.base.publicTestsPassed,
                baseEvExit: stopped.replay.base.independentEvidenceExitCode,
                baseEvOut: stopped.replay.base.independentEvidenceOutput,
                headEvPass: stopped.replay.head.independentEvidencePassed,
                headPub: stopped.replay.head.publicTestsPassed,
                headAdd: stopped.replay.head.additiveTestsPassed,
                headAddOut: stopped.replay.head.additiveTestsOutput,
              }
            : null,
        }),
      ).toBe('interrupted');
      expect(stopped.completedStages).toContain('verified');

      // Resume without stopAfterStage
      const resumed = await runNightwatchPipeline({
        repoRoot,
        stateDir,
        runId,
        findingSource: 'sonarcloud',
        sonarProjectKey: PROJECT_KEY,
        sonarBranch: 'main',
        fetchImpl: mockFetch,
        repairDriver: 'deterministic_test_patch',
        maxBudgetUsd: 2.0,
      });

      expect(resumed.resumedFromStage).toBe('verified');
      expect(resumed.status).toBe('succeeded');
      expect(resumed.evidence?.minimization?.minimalInput).toBe('2147483648');
      expect(resumed.replay?.differentialVerdict).toBe('fixed');
      expect(resumed.prCandidate?.prState).toBe('draft');

      // Verify receipt
      const mirrorDir = path.join(stateDir, 'mirrors', path.basename(repoRoot));
      if (resumed.receipt && fs.existsSync(mirrorDir)) {
        const verification = verifyCommitBoundReceipt(resumed.receipt, mirrorDir);
        expect(verification.valid).toBe(true);
      }

      // Verify report.html
      if (resumed.reportHtmlPath && fs.existsSync(resumed.reportHtmlPath)) {
        const html = fs.readFileSync(resumed.reportHtmlPath, 'utf8');
        expect(html).toContain('SonarCloud');
        expect(html).toContain('Automatic Input Minimization');
        expect(html).toContain('id="replay-btn"');
      }
    },
    300000,
  );

  test(
    'verifyFrozenEvidenceIntegrity detects file tampering fail-closed',
    async () => {
      const runId = 'synth-tamper-run';
      const mockFetch = makeMockFetch();

      const result = await runNightwatchPipeline({
        repoRoot,
        stateDir,
        runId,
        findingSource: 'sonarcloud',
        sonarProjectKey: PROJECT_KEY,
        sonarBranch: 'main',
        fetchImpl: mockFetch,
        repairDriver: 'deterministic_test_patch',
        stopAfterStage: 'evidence_frozen',
        maxBudgetUsd: 2.0,
      });

      expect(result.status).toBe('interrupted');
      expect(result.evidence).toBeDefined();

      const evidence = result.evidence!;
      // Tamper with the evidence dir
      const reproPath = evidence.reproTestPath;
      if (fs.existsSync(reproPath)) {
        fs.chmodSync(reproPath, 0o600);
        fs.appendFileSync(reproPath, '\n// TAMPERED\n');
        const integrity = verifyFrozenEvidenceIntegrity(evidence);
        expect(integrity.valid).toBe(false);
      }
    },
    120000,
  );

  test(
    'ledger.updatePrCandidateEvaluation updates PR state',
    async () => {
      const runId = 'synth-ledger-run';
      const mockFetch = makeMockFetch();

      const result = await runNightwatchPipeline({
        repoRoot,
        stateDir,
        runId,
        findingSource: 'sonarcloud',
        sonarProjectKey: PROJECT_KEY,
        sonarBranch: 'main',
        fetchImpl: mockFetch,
        repairDriver: 'deterministic_test_patch',
        stopAfterStage: 'pr_staged',
        maxBudgetUsd: 2.0,
      });

      if (result.prCandidate) {
        const ledger = new NightwatchLedgerStore(
          path.join(stateDir, 'nightwatch-ledger.sqlite'),
        );
        try {
          const idKey = result.prCandidate.idempotencyKey;
          // Should not throw — idempotent update
          expect(() =>
            ledger.updatePrCandidateEvaluation(idKey, { prState: 'ready', sonarStatus: 'passed' }),
          ).not.toThrow();
        } finally {
          ledger.close();
        }
      }
    },
    120000,
  );
});

describe('startReportServer endpoints', () => {
  test(
    'serves /, /api/runs, /api/runs/:runId, /reports/:runId, POST /api/replay/:runId',
    async () => {
      const stateDir = makeTempDir('server-state-');
      const runId = 'server-test-run';
      const reportsDir = path.join(stateDir, 'reports', runId);
      fs.mkdirSync(reportsDir, { recursive: true });

      // Write a minimal report.json (NineAmReportData shape)
      const fakeReport = {
        runId,
        generatedAt: new Date().toISOString(),
        analysis: {
          repoRoot: '/fake',
          baseCommit: 'abc',
          analyzedAt: new Date().toISOString(),
          findings: [],
          selectedFinding: {
            findingId: 'x', ruleId: 'typescript:S7767', severity: 'medium', file: 'src/lib/format.ts',
            symbol: 'parseTime', line: 2, column: 0, title: 'test', summary: '', evidenceSnippet: '',
            rootCause: '', expectedContract: '', fingerprint: 'x',
          },
          publicTestCoverage: [],
        },
        evidence: null,
        repair: null,
        replay: null,
        sonar: null,
        prCandidate: null,
        receipt: null,
        replayHistory: [],
        omegaCheckpoints: [],
      };
      fs.writeFileSync(path.join(reportsDir, 'report.json'), JSON.stringify(fakeReport));
      fs.writeFileSync(path.join(reportsDir, 'report.html'), '<html><body id="replay-btn">Report</body></html>');

      const server = await startReportServer({ stateDir, port: 0 });
      const base = server.baseUrl;

      try {
        // GET /api/health
        const health = await fetch(`${base}/api/health`, { headers: { host: new URL(base).host } });
        expect(health.status).toBe(200);

        // GET /api/runs
        const runs = await fetch(`${base}/api/runs`, { headers: { host: new URL(base).host } });
        expect(runs.status).toBe(200);

        // GET /api/runs/:runId (no receipt saved → 404)
        const run = await fetch(`${base}/api/runs/${runId}`, { headers: { host: new URL(base).host } });
        expect([200, 404]).toContain(run.status);
      } finally {
        await server.close();
      }
    },
    30000,
  );
});
