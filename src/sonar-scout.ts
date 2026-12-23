/**
 * src/sonar-scout.ts
 * Live SonarCloud public API supply + safe maintainability/reliability triage.
 * Milestone 2 — nightwatch-replay
 */

import { execFileSync } from 'node:child_process';
import { resolveSonarSettings } from './sonar-settings.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import ts from 'typescript';
import { resolveExecutable } from './executable-resolver.js';
import { fetchWithRateLimitBackoff, interruptibleSleep } from './rate-limit.js';
import { captureBugTarget, isBugRule, isTypeScriptSource } from './sonar-bug-target.js';
import { mapPublicTestCoverage } from './umami-analyzer.js';
import type {
  AnalysisResult,
  FindingSource,
  ReplayOracleKind,
  SonarFullRankingReport,
  SonarRankedIssue,
  SonarRawIssue,
  SonarScoutCandidate,
  SonarScoutRejectionCounts,
  SonarScoutReport,
  SonarSkipReasonCode,
  StaticFinding,
} from './types.js';

// ---------------------------------------------------------------------------
// Sensitive path patterns — reject files matching any of these
// ---------------------------------------------------------------------------
export const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /auth/i,
  /api[-_]?key/i,
  /password/i,
  /secret/i,
  /token/i,
  /crypto/i,
  /session/i,
  /permissions/i,
  /middleware/i,
  /security/i,
  /cookie/i,
  /oauth/i,
  /jwt/i,
  /prisma[\\/]migrations/i,
  /\.github[\\/]workflows/i,
  /dockerfile/i,
  /docker-compose/i,
  /\.env/i,
];

export function isSensitiveFilePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return SENSITIVE_PATH_PATTERNS.some((p) => p.test(normalized));
}

// ---------------------------------------------------------------------------
// Supported safe rules — only maintainability/reliability rules, no security
// ---------------------------------------------------------------------------
interface RuleMeta {
  priority: number;
  rootCause: string;
  expectedContract: string;
}

export const SUPPORTED_SAFE_RULES: Readonly<Record<string, RuleMeta>> = {
  'typescript:S9383': {
    priority: 220,
    rootCause: 'A promise is discarded without a rejection handler',
    expectedContract: 'Preserve the call and handle rejection by awaiting, returning, or attaching a substantive terminal rejection handler',
  },
  'typescript:S7727': {
    priority: 210,
    rootCause: 'Passing a function directly to map can accidentally pass the index and array as extra arguments',
    expectedContract: 'Adapt the callback so it receives only the intended mapped value',
  },
  'typescript:S3923': {
    priority: 200,
    rootCause: 'The conditional expression returns the same value in both branches',
    expectedContract: 'Restore the intended distinct branch behavior, or simplify the redundant conditional without dropping side effects',
  },
  'typescript:S7767': {
    priority: 100,
    rootCause:
      '`~~` double-bitwise-NOT truncates to 32-bit signed integer, overflowing values >= 2^31',
    expectedContract: 'Replace `~~val` with `Math.trunc(val)` for safe integer truncation',
  },
  'typescript:S8786': {
    priority: 80,
    rootCause: 'Super-linear (polynomial or exponential) regex backtracking worst-case complexity',
    expectedContract: 'Simplify regex to linear-time equivalent without nested or overlapping quantifiers',
  },
  'typescript:S2871': {
    priority: 75,
    rootCause: 'Array.prototype.sort() without explicit comparator uses unstable code-unit order',
    expectedContract:
      'Provide explicit comparator: `(a, b) => a.localeCompare(b)` or numeric `(a, b) => a - b`',
  },
  'typescript:S7773': {
    priority: 65,
    rootCause:
      'Prefer ES6 Number.parseInt / Number.parseFloat over global parseInt / parseFloat (identical runtime semantics; maintainability modernization)',
    expectedContract: 'Prefer `Number.parseInt` / `Number.parseFloat` for explicit ES6 namespace usage',
  },
  'typescript:S6638': {
    priority: 190,
    rootCause: 'Constant truthiness on LHS of `||` makes the right side unreachable',
    expectedContract: 'Remove the constant-truthy LHS or restructure the conditional',
  },
};

// ---------------------------------------------------------------------------
// SonarCloud API fetch
// ---------------------------------------------------------------------------

export const SONAR_ISSUE_PAGE_SIZE = 500;

/** The crew spends at most one API read per tick. No branch discovery, pagination loop or inline retries. */
export async function fetchSonarIssuePage(options: {
  readonly hostUrl: string;
  readonly projectKey: string;
  readonly branch?: string;
  readonly token?: string;
  readonly page: number;
  readonly fetchImpl?: typeof fetch;
  readonly signal: AbortSignal;
}): Promise<{ readonly total: number; readonly issues: SonarRawIssue[] }> {
  const query = new URLSearchParams({
    componentKeys: options.projectKey, resolved: 'false', ps: String(SONAR_ISSUE_PAGE_SIZE), p: String(options.page),
  });
  // Without a branch, SonarQube searches the project's main branch, whatever its name.
  if (options.branch) query.set('branch', options.branch);
  const response = await (options.fetchImpl ?? fetch)(`${options.hostUrl}/api/issues/search?${query}`, {
    headers: { Accept: 'application/json', ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}) },
    signal: AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok) throw new Error(`SonarCloud issues/search failed: ${response.status} ${response.statusText}`);
  return await response.json() as { total: number; issues: SonarRawIssue[] };
}

export async function fetchSonarOpenIssues(options: {
  hostUrl?: string;
  projectKey: string;
  token?: string;
  branch?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  pageDelayMs?: number;
  onRateLimitWait?: (waitMs: number, reason: string) => void | Promise<void>;
}): Promise<{ issues: SonarRawIssue[]; total: number; analyzedBranchSha: string | null; branch: string }> {
  const { sonarHostUrl: hostUrl, sonarProjectKey: projectKey, sonarToken: token, sonarBranch: branch } = resolveSonarSettings({
    sonarHostUrl: options.hostUrl, sonarProjectKey: options.projectKey, sonarToken: options.token, sonarBranch: options.branch,
  });
  const { fetchImpl = fetch } = options;
  const timeoutMs = options.timeoutMs ?? 30000;
  const pageDelayMs = options.pageDelayMs ?? (options.fetchImpl ? 0 : 250);

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const fetchWithTimeout = async (url: string): Promise<Response> => {
    return fetchWithRateLimitBackoff(
      url,
      { headers },
      {
        fetchImpl,
        timeoutMs,
        maxRetries: 3,
        baseDelayMs: options.fetchImpl ? 50 : 2_000,
        maxDelayMs: 60_000,
        signal: options.signal,
        onRateLimitWait: options.onRateLimitWait,
      },
    );
  };

  // Fetch branch list to get analyzedBranchSha
  let analyzedBranchSha: string | null = null;
  let resolvedBranch = branch ?? 'main';

  try {
    const branchesUrl = `${hostUrl}/api/project_branches/list?project=${encodeURIComponent(projectKey)}`;
    const branchRes = await fetchWithTimeout(branchesUrl);
    if (branchRes.ok) {
      const branchData = (await branchRes.json()) as {
        branches?: Array<{ name: string; analysisDate?: string; commit?: { sha: string }; isMain?: boolean }>;
      };
      const branches = branchData.branches ?? [];
      const targetBranch =
        branches.find((b) => b.name === resolvedBranch) ??
        branches.find((b) => b.isMain === true) ??
        branches[0];
      if (targetBranch) {
        resolvedBranch = targetBranch.name;
        analyzedBranchSha = targetBranch.commit?.sha ?? null;
      }
    }
  } catch {
    // Non-fatal: proceed without branch SHA
  }

  // Paginate issues
  const allIssues: SonarRawIssue[] = [];
  let total = 0;
  const pageSize = 100;
  const maxPages = 10;

  for (let page = 1; page <= maxPages; page++) {
    if (page > 1 && pageDelayMs > 0) {
      const slept = await interruptibleSleep(pageDelayMs, { signal: options.signal });
      if (!slept.completed) break;
    }
    const branchParam = resolvedBranch ? `&branch=${encodeURIComponent(resolvedBranch)}` : '';
    const issuesUrl = `${hostUrl}/api/issues/search?componentKeys=${encodeURIComponent(projectKey)}&resolved=false&ps=${pageSize}&p=${page}${branchParam}`;
    const res = await fetchWithTimeout(issuesUrl);
    if (!res.ok) {
      throw new Error(`SonarCloud issues/search failed: ${res.status} ${res.statusText}`);
    }
    const data = (await res.json()) as { total: number; issues: SonarRawIssue[] };
    total = data.total;
    allIssues.push(...data.issues);
    if (allIssues.length >= total || allIssues.length >= maxPages * pageSize) {
      break;
    }
  }

  return { issues: allIssues, total, analyzedBranchSha, branch: resolvedBranch };
}

// ---------------------------------------------------------------------------
// AST helper: find enclosing function/method symbol name at a line
// ---------------------------------------------------------------------------
function findEnclosingSymbol(sourceFile: ts.SourceFile, targetLine: number): string {
  // targetLine is 1-based; clamp to valid line range to avoid TS compiler Debug Failure
  const lineCount = sourceFile.getLineStarts().length;
  if (lineCount === 0) return '<module>';
  const clampedLine = Math.max(0, Math.min(targetLine - 1, lineCount - 1));
  const targetPos = sourceFile.getPositionOfLineAndCharacter(clampedLine, 0);

  let bestSymbol = '<module>';
  let bestStart = -1;

  function visit(node: ts.Node): void {
    const isNamedFunction =
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node);

    if (isNamedFunction) {
      const start = node.getStart(sourceFile);
      const end = node.getEnd();
      if (start <= targetPos && targetPos <= end && start > bestStart) {
        bestStart = start;
        const nameNode = (node as ts.FunctionDeclaration).name;
        if (nameNode) {
          bestSymbol = nameNode.getText(sourceFile);
        } else if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
          bestSymbol = (node as ts.MethodDeclaration).name.getText(sourceFile);
        } else {
          // Try to find from parent variable declaration
          const parent = node.parent;
          if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
            bestSymbol = parent.name.getText(sourceFile);
          } else if (parent && ts.isPropertyDeclaration(parent)) {
            bestSymbol = (parent.name as ts.Identifier).getText(sourceFile);
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return bestSymbol;
}

// ---------------------------------------------------------------------------
// Triage & Full Per-Issue Ranking
// ---------------------------------------------------------------------------

const SEVERITY_ORDER: Readonly<Record<string, number>> = {
  BLOCKER: 5,
  CRITICAL: 4,
  MAJOR: 3,
  MINOR: 2,
  INFO: 1,
};

const TEST_FILE_EXTS = ['.test.ts', '.test.tsx', '.spec.ts', '.spec.tsx'] as const;

function buildSonarIssueUrl(hostUrl: string, projectKey: string, issueKey: string): string {
  return `${hostUrl}/project/issues?id=${encodeURIComponent(projectKey)}&issues=${encodeURIComponent(issueKey)}&open=${encodeURIComponent(issueKey)}`;
}

function replayOracleKindForRule(rule: string): ReplayOracleKind {
  return isBugRule(rule) ? 'static_recheck' : rule === 'typescript:S7767' ? 'behavioral_minimized' : 'static_plus_public_test';
}

function findPublicTestFile(repoRoot: string, posixRel: string): string | null {
  const base = posixRel.replace(/\.(ts|tsx|js|jsx)$/, '');
  for (const ext of TEST_FILE_EXTS) {
    if (fs.existsSync(path.join(repoRoot, base + ext))) {
      return base + ext;
    }
  }
  return null;
}

function isSecurityOrHotspotIssue(issue: SonarRawIssue): boolean {
  return (
    issue.type === 'VULNERABILITY' ||
    issue.type === 'SECURITY_HOTSPOT' ||
    /^secrets:/i.test(issue.rule) ||
    /^docker:/i.test(issue.rule) ||
    /^githubactions:/i.test(issue.rule)
  );
}

interface IssueGateSkip {
  readonly code: SonarSkipReasonCode;
  readonly reason: string;
  readonly rejectionBucket: keyof SonarScoutRejectionCounts;
}

function evaluatePreGroupGate(params: {
  issue: SonarRawIssue;
  posixRel: string;
  repoRoot: string;
  preferredRule?: string;
  preferredFile?: string;
}): IssueGateSkip | null {
  const { issue, posixRel, repoRoot, preferredRule, preferredFile } = params;

  if (isSecurityOrHotspotIssue(issue)) {
    return {
      code: 'security_or_hotspot',
      reason: `Excluded by safety policy: ${issue.type} / security-domain rule ${issue.rule} requires human review`,
      rejectionBucket: 'securityOrHotspot',
    };
  }

  if (isSensitiveFilePath(posixRel)) {
    return {
      code: 'sensitive_file',
      reason: `Excluded by safety policy: '${posixRel}' matches a sensitive path pattern`,
      rejectionBucket: 'sensitiveFile',
    };
  }

  const isTestFile =
    /\.(test|spec)\.[cm]?[jt]sx?$/i.test(posixRel) || /(?:\.(?:test|spec)|(?:^|\/)(?:__tests__|tests))\//i.test(posixRel);
  if (isTestFile) {
    return {
      code: 'test_file',
      reason: `Skipped: '${posixRel}' is a protected test/spec file (Nightwatch never modifies existing tests)`,
      rejectionBucket: 'nonSourceOrScript',
    };
  }

  const isSourceDir = (posixRel.startsWith('src/') || posixRel.startsWith('packages/')) && !posixRel.split('/').includes('..');
  if (!isSourceDir) {
    return {
      code: 'non_source_or_script',
      reason: `Skipped: '${posixRel}' is outside production source roots (src/, packages/)`,
      rejectionBucket: 'nonSourceOrScript',
    };
  }

  if (isBugRule(issue.rule) && (!isTypeScriptSource(posixRel) ||
      /(?:^|\/)(?:__generated__|generated|dist|build|node_modules|\.next)(?:\/|$)|\.generated\./i.test(posixRel))) {
    return { code: 'non_source_or_script', reason: 'Skipped: requires non-generated TypeScript source', rejectionBucket: 'nonSourceOrScript' };
  }

  if (!Object.hasOwn(SUPPORTED_SAFE_RULES, issue.rule)) {
    return {
      code: 'unsupported_rule',
      reason: `Skipped: rule '${issue.rule}' has no verified Nightwatch repair contract or independent replay oracle`,
      rejectionBucket: 'unsupportedRule',
    };
  }

  const ruleMismatch = Boolean(preferredRule && issue.rule !== preferredRule);
  const fileMismatch = Boolean(preferredFile && !posixRel.includes(preferredFile));
  if (ruleMismatch || fileMismatch) {
    return {
      code: 'filtered_by_preference',
      reason: `Skipped: excluded by caller preferredRule/preferredFile filter`,
      rejectionBucket: 'unsupportedRule',
    };
  }

  if (!fs.existsSync(path.join(repoRoot, posixRel))) {
    return {
      code: 'missing_local_file',
      reason: `Skipped: source file '${posixRel}' not found in local checkout`,
      rejectionBucket: 'missingPublicTest',
    };
  }

  return null;
}

function compareRankedIssues(a: SonarRankedIssue, b: SonarRankedIssue): number {
  if (a.replayable !== b.replayable) {
    return a.replayable ? -1 : 1;
  }
  if (b.score !== a.score) {
    return b.score - a.score;
  }
  const sevDiff = (SEVERITY_ORDER[b.severity] ?? 0) - (SEVERITY_ORDER[a.severity] ?? 0);
  if (sevDiff !== 0) {
    return sevDiff;
  }
  const fileDiff = a.file.localeCompare(b.file);
  if (fileDiff !== 0) {
    return fileDiff;
  }
  const lineDiff = (a.line ?? 0) - (b.line ?? 0);
  if (lineDiff !== 0) {
    return lineDiff;
  }
  return a.key.localeCompare(b.key);
}

function loadSourceFileCached(
  repoRoot: string,
  relFile: string,
  astCache: Map<string, ts.SourceFile | null>,
): ts.SourceFile | null {
  if (astCache.has(relFile)) return astCache.get(relFile) ?? null;
  const absPath = path.join(repoRoot, relFile);
  if (!fs.existsSync(absPath)) {
    astCache.set(relFile, null);
    return null;
  }
  try {
    const src = fs.readFileSync(absPath, 'utf8');
    const sf = ts.createSourceFile(relFile, src, ts.ScriptTarget.Latest, true);
    astCache.set(relFile, sf);
    return sf;
  } catch {
    astCache.set(relFile, null);
    return null;
  }
}

function buildSkippedRankedIssue(params: {
  issue: SonarRawIssue;
  hostUrl: string;
  projectKey: string;
  posixRel: string;
  symbol: string | null;
  skipReasonCode: SonarSkipReasonCode;
  skipReason: string;
  frameworkCoupled: boolean;
}): SonarRankedIssue {
  const { issue, hostUrl, projectKey, posixRel, symbol, skipReasonCode, skipReason, frameworkCoupled } =
    params;
  return {
    rank: 0,
    key: issue.key,
    rule: issue.rule,
    type: issue.type,
    severity: issue.severity,
    file: posixRel,
    line: issue.line ?? issue.textRange?.startLine ?? null,
    symbol,
    message: issue.message,
    replayable: false,
    replayOracleKind: null,
    score: 0,
    scoreBreakdown: 'skipped',
    skipReasonCode,
    skipReason,
    publicTestFile: null,
    frameworkCoupled,
    candidateFindingId: null,
    sonarIssueUrl: buildSonarIssueUrl(hostUrl, projectKey, issue.key),
  };
}

function extractEvidenceSnippet(sf: ts.SourceFile | null, issueLine: number, fallback: string): string {
  if (!sf) return fallback;
  const srcLines = sf.getText().split('\n');
  const snipLo = Math.max(0, issueLine - 1 - 4);
  const snipHi = Math.min(srcLines.length - 1, issueLine - 1 + 4);
  return srcLines
    .slice(snipLo, snipHi + 1)
    .map((lineText, idx) => `${snipLo + idx + 1}: ${lineText}`)
    .join('\n');
}

function computeCandidateScore(
  priority: number,
  posixRel: string,
  issueCount: number,
  frameworkCoupled: boolean,
): { score: number; scoreBreakdown: string } {
  let score = priority;
  const reasons: string[] = [`rule=${priority}`];
  if (posixRel.startsWith('src/lib/')) {
    score += 15;
    reasons.push('+15(src/lib)');
  }
  const multiBonus = Math.min(25, (issueCount - 1) * 5);
  if (multiBonus > 0) {
    score += multiBonus;
    reasons.push(`+${multiBonus}(multi-issue)`);
  }
  if (!frameworkCoupled) {
    score += 10;
    reasons.push('+10(no-db-react)');
  }
  return { score, scoreBreakdown: reasons.join(', ') };
}

const LANE_A_BEHAVIORAL_RULES: ReadonlySet<string> = new Set([
  'typescript:S7767',
  'typescript:S8786',
  'typescript:S2871',
]);

function computeLaneACandidateScore(
  priority: number,
  posixRel: string,
  issueCount: number,
  frameworkCoupled: boolean,
): { score: number; scoreBreakdown: string } {
  const isFrameworkOrUi = frameworkCoupled || posixRel.endsWith('.tsx');
  let score = priority;
  const reasons: string[] = [`rule=${priority}`];
  if (
    posixRel.startsWith('src/lib/') ||
    posixRel.startsWith('src/tracker/') ||
    posixRel.startsWith('src/openapi/')
  ) {
    score += 15;
    reasons.push('+15(pure-module)');
  }
  const multiBonus = Math.min(25, (issueCount - 1) * 5);
  if (multiBonus > 0) {
    score += multiBonus;
    reasons.push(`+${multiBonus}(multi-issue)`);
  }
  if (!isFrameworkOrUi) {
    score += 30;
    reasons.push('+30(no-db-react)');
  } else {
    score -= 20;
    reasons.push('-20(framework-or-ui)');
  }
  return { score, scoreBreakdown: `${reasons.join(', ')}, lane=A(additive_test)` };
}

function buildLaneACandidate(params: {
  hostUrl: string;
  projectKey: string;
  posixRel: string;
  rule: string;
  symbol: string;
  issues: readonly SonarRawIssue[];
  sf: ts.SourceFile | null;
  frameworkCoupled: boolean;
}): SonarScoutCandidate {
  const { hostUrl, projectKey, posixRel, rule, symbol, issues, sf, frameworkCoupled } = params;
  const ruleMeta = SUPPORTED_SAFE_RULES[rule]!;
  const firstIssue = issues[0]!;
  const issueLine = firstIssue.line ?? firstIssue.textRange?.startLine ?? 1;
  const { score, scoreBreakdown } = computeLaneACandidateScore(
    ruleMeta.priority,
    posixRel,
    issues.length,
    frameworkCoupled,
  );
  const sonarLines = Array.from(
    new Set(
      issues
        .map((i) => i.line ?? i.textRange?.startLine)
        .filter((l): l is number => l !== undefined),
    ),
  ).sort((a, b) => a - b);

  const evidenceSnippet = extractEvidenceSnippet(sf, issueLine, firstIssue.message);
  const fingerprint = `${rule}::${posixRel}::${symbol}::${issueLine}`;
  const findingId = `sonar_lanea_${fingerprint.replace(/[^a-z0-9]/gi, '_').toLowerCase().slice(0, 44)}`;

  const finding: StaticFinding = {
    findingId,
    ruleId: rule,
    severity: 'medium',
    file: posixRel,
    symbol,
    line: issueLine,
    column: firstIssue.textRange?.startOffset ?? 0,
    title: firstIssue.message,
    summary: `[Lane A: additive regression test] ${issues.length} SonarCloud issue(s) for rule ${rule} in ${posixRel}#${symbol}`,
    evidenceSnippet,
    rootCause: ruleMeta.rootCause,
    expectedContract: ruleMeta.expectedContract,
    fingerprint,
    source: 'sonarcloud' as FindingSource,
    sonarIssueKey: firstIssue.key,
    relatedSonarIssueKeys: issues.slice(1).map((i) => i.key),
    sonarLines: sonarLines.length > 0 ? sonarLines : undefined,
    sonarProjectKey: projectKey,
    sonarIssueUrl: buildSonarIssueUrl(hostUrl, projectKey, firstIssue.key),
    sonarType: firstIssue.type,
    sonarSeverity: firstIssue.severity,
    workLane: 'lane_a_additive_test',
  };

  return {
    finding,
    issueCount: issues.length,
    score,
    scoreBreakdown,
    publicTestFile: '',
  };
}

function buildReplayableGroupEntries(params: {
  hostUrl: string;
  projectKey: string;
  posixRel: string;
  rule: string;
  symbol: string;
  issues: readonly SonarRawIssue[];
  publicTestFile: string;
  sf: ts.SourceFile | null;
  frameworkCoupled: boolean;
}): { candidate: SonarScoutCandidate; rankedEntries: SonarRankedIssue[] } {
  const { hostUrl, projectKey, posixRel, rule, symbol, issues, publicTestFile, sf, frameworkCoupled } =
    params;
  const ruleMeta = SUPPORTED_SAFE_RULES[rule]!;
  const firstIssue = issues[0]!;
  const issueLine = firstIssue.line ?? firstIssue.textRange?.startLine ?? 1;
  const { score, scoreBreakdown } = computeCandidateScore(
    ruleMeta.priority,
    posixRel,
    issues.length,
    frameworkCoupled,
  );

  const sonarLines = Array.from(
    new Set(
      issues
        .map((i) => i.line ?? i.textRange?.startLine)
        .filter((l): l is number => l !== undefined),
    ),
  ).sort((a, b) => a - b);

  const evidenceSnippet = extractEvidenceSnippet(sf, issueLine, firstIssue.message);
  const bugTarget = sf && isBugRule(rule) ? captureBugTarget(sf, rule, issueLine, firstIssue.textRange?.startOffset) : undefined;
  const fingerprint = `${rule}::${posixRel}::${symbol}::${isBugRule(rule) ? firstIssue.key : issueLine}`;
  const findingId = isBugRule(rule)
    ? `sonar_bug_${crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 24)}`
    : `sonar_${fingerprint.replace(/[^a-z0-9]/gi, '_').toLowerCase().slice(0, 48)}`;

  const finding: StaticFinding = {
    findingId,
    ruleId: rule,
    severity: 'medium',
    file: posixRel,
    symbol,
    line: issueLine,
    column: firstIssue.textRange?.startOffset ?? 0,
    title: firstIssue.message,
    summary: `${issues.length} SonarCloud issue(s) for rule ${rule} in ${posixRel}#${symbol}`,
    evidenceSnippet,
    rootCause: ruleMeta.rootCause,
    expectedContract: ruleMeta.expectedContract,
    fingerprint,
    source: 'sonarcloud' as FindingSource,
    sonarIssueKey: firstIssue.key,
    relatedSonarIssueKeys: issues.slice(1).map((i) => i.key),
    sonarLines: sonarLines.length > 0 ? sonarLines : undefined,
    sonarProjectKey: projectKey,
    sonarIssueUrl: buildSonarIssueUrl(hostUrl, projectKey, firstIssue.key),
    sonarType: firstIssue.type,
    sonarSeverity: firstIssue.severity,
    targetTestFile: publicTestFile || undefined,
    ...(bugTarget ? { bugTarget } : {}),
  };

  const oracleKind = replayOracleKindForRule(rule);
  const rankedEntries: SonarRankedIssue[] = issues.map((issue) => ({
    rank: 0,
    key: issue.key,
    rule: issue.rule,
    type: issue.type,
    severity: issue.severity,
    file: posixRel,
    line: issue.line ?? issue.textRange?.startLine ?? null,
    symbol,
    message: issue.message,
    replayable: true,
    replayOracleKind: oracleKind,
    score,
    scoreBreakdown,
    skipReasonCode: null,
    skipReason: null,
    publicTestFile: publicTestFile || null,
    frameworkCoupled,
    candidateFindingId: findingId,
    sonarIssueUrl: buildSonarIssueUrl(hostUrl, projectKey, issue.key),
  }));

  return {
    candidate: { finding, issueCount: issues.length, score, scoreBreakdown, publicTestFile },
    rankedEntries,
  };
}

/**
 * Ranks every open SonarCloud issue and records per-issue replayability
 * and explicit skip reasons when non-replayable. Does not throw if 0 issues
 * are replayable.
 */
export function rankAllSonarIssues(params: {
  repoRoot: string;
  hostUrl: string;
  projectKey: string;
  branch: string;
  analyzedBranchSha: string | null;
  rawIssues: readonly SonarRawIssue[];
  preferredRule?: string;
  preferredFile?: string;
}): SonarFullRankingReport {
  const { repoRoot, hostUrl, projectKey, branch, analyzedBranchSha, rawIssues } = params;
  const fetchedAt = new Date().toISOString();

  const rejected: SonarScoutRejectionCounts = {
    securityOrHotspot: 0,
    sensitiveFile: 0,
    nonSourceOrScript: 0,
    unsupportedRule: 0,
    missingPublicTest: 0,
  };
  const skipReasonBreakdown: Record<string, number> = {};
  const recordSkipReason = (code: SonarSkipReasonCode): void => {
    skipReasonBreakdown[code] = (skipReasonBreakdown[code] ?? 0) + 1;
  };

  const componentPrefix = `${projectKey}:`;
  const astCache = new Map<string, ts.SourceFile | null>();
  const unranked: SonarRankedIssue[] = [];
  const groups = new Map<
    string,
    { relFile: string; posixRel: string; rule: string; symbol: string; issues: SonarRawIssue[] }
  >();

  for (const issue of rawIssues) {
    const rel = issue.component.startsWith(componentPrefix)
      ? issue.component.slice(componentPrefix.length)
      : issue.component;
    const posixRel = rel.replace(/\\/g, '/');
    const gateSkip = evaluatePreGroupGate({
      issue,
      posixRel,
      repoRoot,
      preferredRule: params.preferredRule,
      preferredFile: params.preferredFile,
    });

    if (gateSkip) {
      rejected[gateSkip.rejectionBucket]++;
      recordSkipReason(gateSkip.code);
      unranked.push(
        buildSkippedRankedIssue({
          issue,
          hostUrl,
          projectKey,
          posixRel,
          symbol: null,
          skipReasonCode: gateSkip.code,
          skipReason: gateSkip.reason,
          frameworkCoupled: false,
        }),
      );
      continue;
    }

    const sf = loadSourceFileCached(repoRoot, rel, astCache);
    const issueLine = issue.line ?? issue.textRange?.startLine ?? 1;
    const anchor = sf && isBugRule(issue.rule) ? captureBugTarget(sf, issue.rule, issueLine, issue.textRange?.startOffset) : undefined;
    const symbol = anchor ? anchor.scope.join('.') || '<module>' : sf ? findEnclosingSymbol(sf, issueLine) : '<module>';
    if (isBugRule(issue.rule)) {
      const generated = sf && /(?:@generated|automatically generated|auto-generated|do not edit)/i.test(sf.text.slice(0, 500).split(/\r?\n/).filter((line) => /^\s*(?:\/\/|\/\*|\*)/.test(line)).join('\n'));
      if (!anchor || generated) {
        const code = generated ? 'non_source_or_script' : 'unlocatable_bug_target';
        rejected[generated ? 'nonSourceOrScript' : 'unsupportedRule']++;
        recordSkipReason(code);
        unranked.push(buildSkippedRankedIssue({ issue, hostUrl, projectKey, posixRel, symbol,
          skipReasonCode: code, skipReason: generated ? 'Skipped: generated source header' : 'Skipped: no unambiguous TypeScript expression at the Sonar location',
          frameworkCoupled: false }));
        continue;
      }
    }
    const key = `${rel}::${issue.rule}::${isBugRule(issue.rule) ? issue.key : symbol}`;
    const existingGroup = groups.get(key);
    if (existingGroup) {
      existingGroup.issues.push(issue);
    } else {
      groups.set(key, { relFile: rel, posixRel, rule: issue.rule, symbol, issues: [issue] });
    }
  }

  const candidates: SonarScoutCandidate[] = [];
  const laneACandidates: SonarScoutCandidate[] = [];

  for (const group of groups.values()) {
    const publicTestFile = findPublicTestFile(repoRoot, group.posixRel);
    const sf = loadSourceFileCached(repoRoot, group.relFile, astCache);
    const frameworkCoupled = sf ? /prisma|clickhouse|react/i.test(sf.getText()) : false;

    if (!publicTestFile && !isBugRule(group.rule)) {
      rejected.missingPublicTest++;
      if (LANE_A_BEHAVIORAL_RULES.has(group.rule)) {
        laneACandidates.push(
          buildLaneACandidate({
            hostUrl,
            projectKey,
            posixRel: group.posixRel,
            rule: group.rule,
            symbol: group.symbol,
            issues: group.issues,
            sf,
            frameworkCoupled,
          }),
        );
      }
      for (const issue of group.issues) {
        recordSkipReason('missing_public_test');
        unranked.push(
          buildSkippedRankedIssue({
            issue,
            hostUrl,
            projectKey,
            posixRel: group.posixRel,
            symbol: group.symbol,
            skipReasonCode: 'missing_public_test',
            skipReason: LANE_A_BEHAVIORAL_RULES.has(group.rule)
              ? `No co-located public unit test for '${group.posixRel}' (eligible for Lane A additive regression test authoring)`
              : `Skipped: no co-located public unit test file found for '${group.posixRel}' to guard against regressions`,
            frameworkCoupled,
          }),
        );
      }
      continue;
    }

    const built = buildReplayableGroupEntries({
      hostUrl,
      projectKey,
      posixRel: group.posixRel,
      rule: group.rule,
      symbol: group.symbol,
      issues: group.issues,
      publicTestFile: publicTestFile ?? '',
      sf,
      frameworkCoupled,
    });
    candidates.push(built.candidate);
    unranked.push(...built.rankedEntries);
  }

  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      a.finding.file.localeCompare(b.finding.file) ||
      a.finding.line - b.finding.line,
  );
  laneACandidates.sort(
    (a, b) =>
      b.score - a.score ||
      a.finding.file.localeCompare(b.finding.file) ||
      a.finding.line - b.finding.line,
  );

  unranked.sort(compareRankedIssues);
  const rankedIssues: SonarRankedIssue[] = unranked.map((item, idx) => ({
    ...item,
    rank: idx + 1,
  }));

  const replayableIssuesCount = rankedIssues.filter((i) => i.replayable).length;
  const skippedIssuesCount = rankedIssues.length - replayableIssuesCount;

  return {
    hostUrl,
    projectKey,
    branch,
    analyzedBranchSha,
    fetchedAt,
    totalOpenIssues: rawIssues.length,
    replayableIssuesCount,
    skippedIssuesCount,
    skipReasonBreakdown,
    rejected,
    eligibleCandidates: candidates,
    laneACandidates,
    selectedCandidate: candidates[0] ?? null,
    rankedIssues,
  };
}

export function triageSonarIssues(params: {
  repoRoot: string;
  hostUrl: string;
  projectKey: string;
  branch: string;
  analyzedBranchSha: string | null;
  rawIssues: readonly SonarRawIssue[];
  preferredRule?: string;
  preferredFile?: string;
}): SonarScoutReport {
  const full = rankAllSonarIssues(params);
  if (!full.selectedCandidate) {
    throw new Error(
      `No eligible SonarCloud candidates found after triage. Rejected: ${JSON.stringify(full.rejected)}`,
    );
  }

  return {
    hostUrl: full.hostUrl,
    projectKey: full.projectKey,
    branch: full.branch,
    analyzedBranchSha: full.analyzedBranchSha,
    fetchedAt: full.fetchedAt,
    totalOpenIssues: full.totalOpenIssues,
    replayableIssuesCount: full.replayableIssuesCount,
    skippedIssuesCount: full.skippedIssuesCount,
    skipReasonBreakdown: full.skipReasonBreakdown,
    rankedIssues: full.rankedIssues,
    rejected: full.rejected,
    eligibleCandidates: full.eligibleCandidates,
    laneACandidates: full.laneACandidates,
    selectedCandidate: full.selectedCandidate,
  };
}

// ---------------------------------------------------------------------------
// High-level scout entry point
// ---------------------------------------------------------------------------

export async function scoutSonarRepository(options: {
  repoRoot: string;
  hostUrl?: string;
  projectKey?: string;
  branch?: string;
  token?: string;
  preferredRule?: string;
  preferredFile?: string;
  fetchImpl?: typeof fetch;
}): Promise<AnalysisResult> {
  const { sonarHostUrl: hostUrl, sonarProjectKey: projectKey, sonarBranch, sonarToken } = resolveSonarSettings({
    sonarHostUrl: options.hostUrl, sonarProjectKey: options.projectKey, sonarBranch: options.branch, sonarToken: options.token,
  });
  const resolvedRoot = path.resolve(options.repoRoot);

  // Get current HEAD commit
  const baseCommit = execFileSync(
    resolveExecutable('git'),
    ['-C', resolvedRoot, 'rev-parse', 'HEAD'],
    { encoding: 'utf8' },
  ).trim();

  const analyzedAt = new Date().toISOString();

  // Fetch issues
  const { issues: rawIssues, analyzedBranchSha, branch } = await fetchSonarOpenIssues({
    hostUrl,
    projectKey,
    token: sonarToken,
    branch: sonarBranch,
    fetchImpl: options.fetchImpl,
  });

  // Triage
  const sonarScout = triageSonarIssues({
    repoRoot: resolvedRoot,
    hostUrl,
    projectKey,
    branch,
    analyzedBranchSha,
    rawIssues,
    preferredRule: options.preferredRule,
    preferredFile: options.preferredFile,
  });

  const { selectedCandidate } = sonarScout;
  const selectedFinding = selectedCandidate.finding;

  // Map public test coverage
  const targetBase = path.basename(selectedFinding.file, path.extname(selectedFinding.file));
  const publicTestCoverage = mapPublicTestCoverage(resolvedRoot, targetBase, selectedFinding.symbol);

  // Check for timezoneAudit (only if src/lib/date.test.ts exists)
  const dateTestPath = path.join(resolvedRoot, 'src', 'lib', 'date.test.ts');
  let timezoneAudit: AnalysisResult['timezoneAudit'] = undefined;
  if (fs.existsSync(dateTestPath)) {
    try {
      const { auditUmamiDateTestTimezoneFixture } = await import('./umami-analyzer.js');
      timezoneAudit = auditUmamiDateTestTimezoneFixture(resolvedRoot);
    } catch {
      // Non-fatal: skip timezone audit if it fails
    }
  }

  // Build all findings list (selected + raw from sonarScout eligibles)
  const findings: StaticFinding[] = sonarScout.eligibleCandidates.map((c) => c.finding);

  return {
    repoRoot: resolvedRoot,
    baseCommit,
    analyzedAt,
    timezoneAudit,
    findings,
    selectedFinding,
    publicTestCoverage,
    source: 'sonarcloud' as FindingSource,
    sonarScout,
  };
}
