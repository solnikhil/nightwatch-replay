import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveExecutable } from './executable-resolver.js';
import { redactSecrets } from './isolation.js';

/**
 * Allowlisted fork repos the publisher may target.
 * Controller-only: NEVER passed to isolated repair workers.
 */
export const ALLOWED_FORK_REPOS: ReadonlySet<string> = new Set(['solnikhil/umami']);

/**
 * Explicitly forbidden upstream repos that must never receive a push.
 * Fail-closed: checked before any git operation.
 */
export const FORBIDDEN_UPSTREAM_REPOS: ReadonlySet<string> = new Set(['umami-software/umami']);

export interface PublishDraftPrParams {
  /** e.g. 'solnikhil/umami' */
  readonly repoFullName: string;
  /** e.g. 'master' */
  readonly baseBranch: string;
  /** e.g. 'nightwatch/sonar-s7767-parse-time' */
  readonly branchName: string;
  readonly worktreeDir: string;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly title: string;
  readonly bodyMarkdown: string;
  /** Override allowed-repos set (default: ALLOWED_FORK_REPOS) */
  readonly allowedRepos?: ReadonlySet<string>;
  /**
   * Fail-closed read-only reconciliation mode: NEVER pushes, NEVER creates a PR,
   * NEVER edits or promotes an existing PR. Only queries open PRs by head branch
   * and returns the reconciled record if found (or throws if none exists).
   */
  readonly reconcileOnly?: boolean;
  /** Injectable for unit testing; default uses resolveExecutable('gh') */
  readonly ghRunner?: (args: string[], cwd: string) => string;
  /** Injectable for unit testing; default uses resolveExecutable('git') */
  readonly gitRunner?: (args: string[], cwd: string) => string;
}

export interface PublishDraftPrResult {
  readonly prNumber: number;
  readonly prUrl: string;
  readonly repoFullName: string;
  readonly branchName: string;
  readonly headCommit: string;
  readonly remoteHeadCommit?: string | null;
  readonly isDraft: boolean;
  readonly createdNew: boolean;
  readonly reconciled: boolean;
}

export class GitHubPublisherError extends Error {
  public readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'GitHubPublisherError';
    this.code = code;
  }
}

const REPO_NAME_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Fail-closed guard: rejects forbidden upstream repos, repos not in the allowlist,
 * and malformed repo name strings.
 */
export function assertAllowedPublishTarget(
  repoFullName: string,
  allowedRepos?: ReadonlySet<string>,
): void {
  if (!REPO_NAME_PATTERN.test(repoFullName)) {
    throw new GitHubPublisherError(
      'INVALID_REPO_NAME',
      `Invalid repo name format: ${repoFullName}`,
    );
  }
  if (FORBIDDEN_UPSTREAM_REPOS.has(repoFullName)) {
    throw new GitHubPublisherError(
      'FORBIDDEN_UPSTREAM_REPO',
      `Refusing to publish to forbidden upstream repo: ${repoFullName}`,
    );
  }
  const allowed = allowedRepos ?? ALLOWED_FORK_REPOS;
  if (!allowed.has(repoFullName)) {
    throw new GitHubPublisherError(
      'REPO_NOT_ALLOWED',
      `Repo ${repoFullName} is not in the allowed set.`,
    );
  }
}

const FORBIDDEN_PATH_PATTERN =
  /(^|\/)(\.env|\.nightwatch|\.tirion|nightwatch-replay|sonar-project\.properties)/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /ghp_/,
  /gho_/,
  /ghs_/,
  /github_pat_/,
  /squ_/,
  /sqp_/,
  /sk-/,
  /npm_/,
  /PRIVATE KEY/,
];

/**
 * Audits the committed diff before pushing to GitHub.
 * Fail-closed: throws GitHubPublisherError on any violation.
 */
export function auditCommittedDiffBeforePush(params: {
  worktreeDir: string;
  baseCommit: string;
  headCommit: string;
  gitRunner: (args: string[], cwd: string) => string;
}): void {
  const { worktreeDir, baseCommit, headCommit, gitRunner } = params;

  const changedFilesRaw = gitRunner(
    ['diff', '--name-only', baseCommit, headCommit],
    worktreeDir,
  );
  const fileList = changedFilesRaw
    .trim()
    .split('\n')
    .map((f) => f.trim())
    .filter((f) => f.length > 0);

  if (fileList.length === 0) {
    throw new GitHubPublisherError(
      'AUDIT_ZERO_FILES',
      'Committed diff contains zero changed files; refusing to publish.',
    );
  }

  for (const filePath of fileList) {
    if (filePath.includes('..')) {
      throw new GitHubPublisherError(
        'AUDIT_PATH_TRAVERSAL',
        `Forbidden path traversal detected in diff: ${filePath}`,
      );
    }
    if (FORBIDDEN_PATH_PATTERN.test(filePath)) {
      throw new GitHubPublisherError(
        'AUDIT_FORBIDDEN_PATH',
        `Forbidden path in committed diff: ${filePath}`,
      );
    }
  }

  const diffText = gitRunner(['diff', baseCommit, headCommit], worktreeDir);

  for (const pattern of SECRET_VALUE_PATTERNS) {
    if (pattern.test(diffText)) {
      throw new GitHubPublisherError(
        'AUDIT_SECRET_DETECTED',
        // Redact the diff text in the error message so tokens are never logged
        redactSecrets(
          'Secret pattern detected in committed diff; refusing to publish.',
        ),
      );
    }
  }
}

function makeDefaultGitRunner(): (args: string[], cwd: string) => string {
  return (args, cwd) => {
    const gitPath = resolveExecutable('git');
    return execFileSync(gitPath, args, { cwd, encoding: 'utf8' });
  };
}

function makeDefaultGhRunner(): (args: string[], cwd: string) => string {
  return (args, cwd) => {
    const ghPath = resolveExecutable('gh');
    return execFileSync(ghPath, args, { cwd, encoding: 'utf8' });
  };
}

/**
 * Idempotent: pushes headCommit then either reconciles an existing open PR for
 * branchName (updates title+body, never creates a duplicate) or creates a new
 * draft PR.
 *
 * NEVER force-pushes. NEVER invoked inside isolated worker environments.
 */
export function publishOrReconcileGitHubDraftPr(
  params: PublishDraftPrParams,
): PublishDraftPrResult {
  const {
    repoFullName,
    baseBranch,
    branchName,
    worktreeDir,
    baseCommit,
    headCommit,
    title,
    bodyMarkdown,
    allowedRepos,
  } = params;

  const gitRunner = params.gitRunner ?? makeDefaultGitRunner();
  const ghRunner = params.ghRunner ?? makeDefaultGhRunner();

  // Guard 1: fail-closed repo target check
  assertAllowedPublishTarget(repoFullName, allowedRepos);

  // Guard 2: audit committed diff before touching the network
  auditCommittedDiffBeforePush({ worktreeDir, baseCommit, headCommit, gitRunner });

  const reconcileOnly = params.reconcileOnly === true;

  // Push without force — skipped completely in fail-closed read-only reconcile mode
  if (!reconcileOnly) {
    const remoteUrl = `https://github.com/${repoFullName}.git`;
    gitRunner(['push', remoteUrl, `${headCommit}:refs/heads/${branchName}`], worktreeDir);
  }

  // Reconcile existing open PRs FIRST to prevent duplicates
  const prListRaw = ghRunner(
    [
      'pr',
      'list',
      '--repo',
      repoFullName,
      '--head',
      branchName,
      '--state',
      'open',
      '--json',
      'number,url,isDraft,headRefOid,state,title',
    ],
    worktreeDir,
  );

  let existingPrs: Array<{
    number: number;
    url: string;
    isDraft: boolean;
    headRefOid: string;
    state: string;
    title: string;
  }>;
  try {
    existingPrs = JSON.parse(prListRaw) as typeof existingPrs;
    if (!Array.isArray(existingPrs)) existingPrs = [];
  } catch {
    existingPrs = [];
  }

  if (existingPrs.length > 0) {
    // Sort by PR number descending to pick the most recent PR
    const sorted = [...existingPrs].sort((a, b) => b.number - a.number);
    const existing = sorted[0];

    // Update title & body ONLY when not in read-only reconcile mode — never create a duplicate PR
    if (!reconcileOnly) {
      ghRunner(
        [
          'pr',
          'edit',
          String(existing.number),
          '--repo',
          repoFullName,
          '--title',
          title,
          '--body',
          bodyMarkdown,
        ],
        worktreeDir,
      );
    }

    return {
      prNumber: existing.number,
      prUrl: existing.url,
      repoFullName,
      branchName,
      headCommit,
      remoteHeadCommit: existing.headRefOid ?? null,
      isDraft: existing.isDraft,
      createdNew: false,
      reconciled: true,
    };
  }

  if (reconcileOnly) {
    throw new GitHubPublisherError(
      'RECONCILE_ONLY_NO_EXISTING_PR',
      `Read-only reconciliation found no existing open PR for ${repoFullName} head branch "${branchName}"; refused to create a new PR.`,
    );
  }

  // Create new draft PR
  const createOutput = ghRunner(
    [
      'pr',
      'create',
      '--draft',
      '--repo',
      repoFullName,
      '--base',
      baseBranch,
      '--head',
      branchName,
      '--title',
      title,
      '--body',
      bodyMarkdown,
    ],
    worktreeDir,
  );

  const prUrl = createOutput.trim();

  // Query the new PR to get the canonical number and confirm isDraft
  const prViewRaw = ghRunner(
    ['pr', 'view', prUrl, '--repo', repoFullName, '--json', 'number,url,isDraft'],
    worktreeDir,
  );
  const prView = JSON.parse(prViewRaw) as { number: number; url: string; isDraft: boolean };

  return {
    prNumber: prView.number,
    prUrl: prView.url,
    repoFullName,
    branchName,
    headCommit,
    isDraft: true,
    createdNew: true,
    reconciled: false,
  };
}

export interface GitHubPrHeadState {
  readonly prNumber: number;
  readonly prUrl: string;
  readonly headRefOid: string;
  readonly isDraft: boolean;
  readonly state: string;
}

export interface OpenGitHubPrInfo {
  readonly number: number;
  readonly url: string;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly isDraft: boolean;
  readonly state: string;
  readonly title: string;
  readonly body: string;
}

/**
 * Read-only query listing open PRs on an allowlisted fork repository.
 * Used by the overnight scheduler to reuse existing open PRs (such as earlier tasks)
 * rather than modifying or duplicating them.
 */
export function listOpenGitHubPrs(params: {
  readonly repoFullName: string;
  readonly allowedRepos?: ReadonlySet<string>;
  readonly ghRunner?: (args: string[], cwd: string) => string;
  readonly cwd?: string;
}): OpenGitHubPrInfo[] {
  const { repoFullName, allowedRepos } = params;
  const ghRunner = params.ghRunner ?? makeDefaultGhRunner();
  const cwd = params.cwd ?? process.cwd();

  assertAllowedPublishTarget(repoFullName, allowedRepos);

  const raw = ghRunner(
    [
      'pr',
      'list',
      '--repo',
      repoFullName,
      '--state',
      'open',
      '--limit',
      '1000',
      '--json',
      'number,url,headRefName,headRefOid,isDraft,state,title,body',
    ],
    cwd,
  );
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed.map((item) => {
    const rec = item as Record<string, unknown>;
    return {
      number: Number(rec.number),
      url: String(rec.url ?? ''),
      headRefName: String(rec.headRefName ?? ''),
      headRefOid: String(rec.headRefOid ?? ''),
      isDraft: Boolean(rec.isDraft),
      state: String(rec.state ?? 'OPEN'),
      title: String(rec.title ?? ''),
      body: String(rec.body ?? ''),
    };
  });
}

export interface ExistingPrMatch {
  readonly pr: OpenGitHubPrInfo;
  readonly matchKind: 'branch' | 'finding_id' | 'sonar_issue_key' | 'rule_file_symbol';
  readonly isExternalBranch: boolean;
}

/**
 * Checks whether an open PR on the target fork already addresses the given finding,
 * either on the exact deterministic task branch or on an earlier task's branch.
 */
export function findMatchingOpenPrForFinding(params: {
  readonly openPrs: readonly OpenGitHubPrInfo[];
  readonly expectedBranchName: string;
  readonly findingId: string;
  readonly ruleId: string;
  readonly file: string;
  readonly symbol: string;
  readonly sonarIssueKey?: string;
}): ExistingPrMatch | null {
  const { openPrs, expectedBranchName, findingId, ruleId, file, symbol, sonarIssueKey } = params;

  const byBranch = openPrs.find((pr) => pr.headRefName === expectedBranchName);
  if (byBranch) {
    return { pr: byBranch, matchKind: 'branch', isExternalBranch: false };
  }

  for (const pr of openPrs) {
    const text = `${pr.title}\n${pr.body}`;
    if (findingId && text.includes(findingId)) {
      return { pr, matchKind: 'finding_id', isExternalBranch: true };
    }
    if (sonarIssueKey && text.includes(sonarIssueKey)) {
      return { pr, matchKind: 'sonar_issue_key', isExternalBranch: true };
    }
    if (
      ruleId &&
      file &&
      symbol &&
      symbol !== '<module>' &&
      text.includes(ruleId) &&
      text.includes(file) &&
      text.includes(symbol)
    ) {
      return { pr, matchKind: 'rule_file_symbol', isExternalBranch: true };
    }
  }

  return null;
}

/**
 * Read-only query for a PR's live head commit SHA and draft/open state.
 * Used by the Morning Report Approve controller to refuse stale receipts fail-closed.
 */
export function fetchGitHubPrHeadState(params: {
  readonly repoFullName: string;
  readonly prNumber: number;
  readonly allowedRepos?: ReadonlySet<string>;
  readonly ghRunner?: (args: string[], cwd: string) => string;
  readonly cwd?: string;
}): GitHubPrHeadState {
  const { repoFullName, prNumber, allowedRepos } = params;
  const ghRunner = params.ghRunner ?? makeDefaultGhRunner();
  const cwd = params.cwd ?? process.cwd();

  assertAllowedPublishTarget(repoFullName, allowedRepos);

  const raw = ghRunner(
    [
      'pr',
      'view',
      String(prNumber),
      '--repo',
      repoFullName,
      '--json',
      'number,url,isDraft,headRefOid,state',
    ],
    cwd,
  );
  const parsed = JSON.parse(raw) as {
    number: number;
    url: string;
    isDraft: boolean;
    headRefOid: string;
    state: string;
  };
  return {
    prNumber: parsed.number,
    prUrl: parsed.url,
    headRefOid: parsed.headRefOid,
    isDraft: Boolean(parsed.isDraft),
    state: parsed.state,
  };
}

/**
 * Promotes a draft PR to ready when readiness checks pass.
 * Fail-closed: refuses if readiness.ready is false.
 */
export function promoteGitHubDraftPrIfReady(params: {
  repoFullName: string;
  prNumber: number;
  readiness: { ready: boolean; blockers: readonly string[] };
  allowedRepos?: ReadonlySet<string>;
  ghRunner?: (args: string[], cwd: string) => string;
  cwd?: string;
}): { promoted: boolean; reason: string } {
  const { repoFullName, prNumber, readiness, allowedRepos } = params;
  const ghRunner = params.ghRunner ?? makeDefaultGhRunner();
  const cwd = params.cwd ?? process.cwd();

  assertAllowedPublishTarget(repoFullName, allowedRepos);

  if (!readiness.ready) {
    return {
      promoted: false,
      reason: readiness.blockers.join('; '),
    };
  }

  ghRunner(['pr', 'ready', String(prNumber), '--repo', repoFullName], cwd);

  return {
    promoted: true,
    reason: 'Promoted draft PR to ready after SHA-bound Sonar + replay verification.',
  };
}

/**
 * Updates ONLY the body of an existing PR on an allowlisted fork using `--body-file`.
 * Never closes, reopens, promotes, or changes title/branch/commits.
 */
export function updateGitHubPrBody(params: {
  readonly repoFullName: string;
  readonly prNumber: number;
  readonly bodyMarkdown: string;
  readonly allowedRepos?: ReadonlySet<string>;
  readonly ghRunner?: (args: string[], cwd: string) => string;
  readonly cwd?: string;
}): void {
  const { repoFullName, prNumber, bodyMarkdown, allowedRepos } = params;
  const ghRunner = params.ghRunner ?? makeDefaultGhRunner();
  const cwd = params.cwd ?? process.cwd();

  assertAllowedPublishTarget(repoFullName, allowedRepos);

  const tmpFile = path.join(
    os.tmpdir(),
    `nightwatch-pr-body-${prNumber}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.md`,
  );
  try {
    fs.writeFileSync(tmpFile, redactSecrets(bodyMarkdown), 'utf8');
    try {
      ghRunner(
        ['pr', 'edit', String(prNumber), '--repo', repoFullName, '--body-file', tmpFile],
        cwd,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('read:project')) {
        throw err;
      }
      // Classic OAuth tokens with `repo` scope lack GraphQL `read:project` required by `gh pr edit`;
      // fall back to REST PATCH updating only the PR body field.
      ghRunner(
        ['api', '--method', 'PATCH', `repos/${repoFullName}/pulls/${prNumber}`, '-F', `body=@${tmpFile}`],
        cwd,
      );
    }
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // best-effort cleanup
    }
  }
}
