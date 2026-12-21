/**
 * src/sonar-scout.ts
 * Live SonarCloud public API supply + safe maintainability/reliability triage.
 * Milestone 2 — nightwatch-replay
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { resolveExecutable } from './executable-resolver.js';
import { mapPublicTestCoverage } from './umami-analyzer.js';
import type {
  AnalysisResult,
  FindingSource,
  SonarRawIssue,
  SonarScoutCandidate,
  SonarScoutRejectionCounts,
  SonarScoutReport,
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
  'typescript:S7767': {
    priority: 100,
    rootCause:
      '`~~` double-bitwise-NOT truncates to 32-bit signed integer, overflowing values >= 2^31',
    expectedContract: 'Replace `~~val` with `Math.trunc(val)` for safe integer truncation',
  },
  'typescript:S8786': {
    priority: 80,
    rootCause: 'Polynomial regex backtracking — regex has exponential worst-case complexity',
    expectedContract: 'Simplify regex to linear-time equivalent without nested quantifiers',
  },
  'typescript:S2871': {
    priority: 75,
    rootCause: 'Array.prototype.sort() without explicit comparator uses unstable code-unit order',
    expectedContract:
      'Provide explicit comparator: `(a, b) => a.localeCompare(b)` or numeric `(a, b) => a - b`',
  },
  'typescript:S7773': {
    priority: 65,
    rootCause: '`parseInt`/`parseFloat` global can produce surprising results without radix',
    expectedContract: 'Prefer `Number.parseInt` / `Number.parseFloat` for explicit intent',
  },
  'typescript:S6638': {
    priority: 60,
    rootCause: 'Constant truthiness on LHS of `||` makes the right side unreachable',
    expectedContract: 'Remove the constant-truthy LHS or restructure the conditional',
  },
};

// ---------------------------------------------------------------------------
// SonarCloud API fetch
// ---------------------------------------------------------------------------

export async function fetchSonarOpenIssues(options: {
  hostUrl?: string;
  projectKey: string;
  token?: string;
  branch?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ issues: SonarRawIssue[]; total: number; analyzedBranchSha: string | null; branch: string }> {
  const hostUrl = (options.hostUrl ?? 'https://sonarcloud.io').replace(/\/$/, '');
  const { projectKey, token, branch, fetchImpl = fetch } = options;
  const timeoutMs = options.timeoutMs ?? 30000;

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const fetchWithTimeout = async (url: string): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { headers, signal: controller.signal });
      return res;
    } finally {
      clearTimeout(timer);
    }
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
// Triage
// ---------------------------------------------------------------------------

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
  const { repoRoot, hostUrl, projectKey, branch, analyzedBranchSha, rawIssues } = params;
  const fetchedAt = new Date().toISOString();

  const rejected: SonarScoutRejectionCounts = {
    securityOrHotspot: 0,
    sensitiveFile: 0,
    nonSourceOrScript: 0,
    unsupportedRule: 0,
    missingPublicTest: 0,
  };

  // Build a component prefix: <projectKey>:
  const componentPrefix = `${projectKey}:`;

  // Parse component key → relative file path
  const relPath = (component: string): string => {
    if (component.startsWith(componentPrefix)) {
      return component.slice(componentPrefix.length);
    }
    return component;
  };

  // Track which AST source files we've parsed
  const astCache = new Map<string, ts.SourceFile>();

  const getSourceFile = (relFile: string): ts.SourceFile | null => {
    if (astCache.has(relFile)) return astCache.get(relFile)!;
    const absPath = path.join(repoRoot, relFile);
    if (!fs.existsSync(absPath)) return null;
    try {
      const src = fs.readFileSync(absPath, 'utf8');
      const sf = ts.createSourceFile(relFile, src, ts.ScriptTarget.Latest, true);
      astCache.set(relFile, sf);
      return sf;
    } catch {
      return null;
    }
  };

  // Group issues by (relFile, rule, symbol)
  type GroupKey = string;
  const groups = new Map<GroupKey, { relFile: string; rule: string; symbol: string; issues: SonarRawIssue[] }>();

  for (const issue of rawIssues) {
    // 1. Security / hotspot rejection
    if (
      issue.type === 'VULNERABILITY' ||
      issue.type === 'SECURITY_HOTSPOT' ||
      /^secrets:/i.test(issue.rule) ||
      /^docker:/i.test(issue.rule) ||
      /^githubactions:/i.test(issue.rule)
    ) {
      rejected.securityOrHotspot++;
      continue;
    }

    const rel = relPath(issue.component);

    // 2. Sensitive file
    if (isSensitiveFilePath(rel)) {
      rejected.sensitiveFile++;
      continue;
    }

    // 3. Must be under src/ or packages/, and not a test/spec file
    const posixRel = rel.replace(/\\/g, '/');
    const isSourceDir = posixRel.startsWith('src/') || posixRel.startsWith('packages/');
    const isTestFile = /\.(test|spec)\.(ts|tsx|js|jsx)$/.test(posixRel) || /\.(test|spec)\//.test(posixRel);
    if (!isSourceDir || isTestFile) {
      rejected.nonSourceOrScript++;
      continue;
    }

    // 4. Supported rule check
    const ruleInSupported = issue.rule in SUPPORTED_SAFE_RULES;
    const matchesPreferred =
      !params.preferredRule || issue.rule === params.preferredRule;
    const fileMatchesPreferred =
      !params.preferredFile || posixRel.includes(params.preferredFile);

    if (!ruleInSupported || !matchesPreferred || !fileMatchesPreferred) {
      rejected.unsupportedRule++;
      continue;
    }

    // 5. Determine symbol from AST
    const issueLine = issue.line ?? issue.textRange?.startLine ?? 1;
    const sf = getSourceFile(rel);
    const symbol = sf ? findEnclosingSymbol(sf, issueLine) : '<module>';

    // 6. Group
    const key: GroupKey = `${rel}::${issue.rule}::${symbol}`;
    if (!groups.has(key)) {
      groups.set(key, { relFile: rel, rule: issue.rule, symbol, issues: [] });
    }
    groups.get(key)!.issues.push(issue);
  }

  // Build candidates from groups, checking for co-located test files
  const candidates: SonarScoutCandidate[] = [];

  for (const [, group] of groups) {
    const { relFile, rule, symbol, issues } = group;
    const posixRel = relFile.replace(/\\/g, '/');

    // Check for public test file
    const base = posixRel.replace(/\.(ts|tsx|js|jsx)$/, '');
    const testExts = ['.test.ts', '.test.tsx', '.spec.ts', '.spec.tsx'];
    let publicTestFile: string | null = null;
    for (const ext of testExts) {
      const testPath = path.join(repoRoot, base + ext);
      if (fs.existsSync(testPath)) {
        publicTestFile = base + ext;
        break;
      }
    }

    if (!publicTestFile) {
      rejected.missingPublicTest++;
      continue;
    }

    const ruleMeta = SUPPORTED_SAFE_RULES[rule]!;
    const firstIssue = issues[0]!;
    const issueLine = firstIssue.line ?? firstIssue.textRange?.startLine ?? 1;

    // Compute score
    let score = ruleMeta.priority;
    const scoreReasons: string[] = [`rule=${ruleMeta.priority}`];

    if (posixRel.startsWith('src/lib/')) {
      score += 15;
      scoreReasons.push('+15(src/lib)');
    }

    const multiBonus = Math.min(25, (issues.length - 1) * 5);
    if (multiBonus > 0) {
      score += multiBonus;
      scoreReasons.push(`+${multiBonus}(multi-issue)`);
    }

    // Check no DB/React imports
    const sf = getSourceFile(relFile);
    let hasFrameworkImports = false;
    if (sf) {
      const src = sf.getText();
      hasFrameworkImports = /prisma|clickhouse|react/i.test(src);
    }
    if (!hasFrameworkImports) {
      score += 10;
      scoreReasons.push('+10(no-db-react)');
    }

    const sonarLines = Array.from(
      new Set(
        issues
          .map((i) => i.line ?? i.textRange?.startLine)
          .filter((l): l is number => l !== undefined),
      ),
    ).sort((a, b) => a - b);

    // Extract surrounding source lines for evidenceSnippet (radius 4)
    let evidenceSnippet = firstIssue.message;
    if (sf) {
      const srcLines = sf.getText().split('\n');
      const snipLo = Math.max(0, issueLine - 1 - 4);
      const snipHi = Math.min(srcLines.length - 1, issueLine - 1 + 4);
      evidenceSnippet = srcLines
        .slice(snipLo, snipHi + 1)
        .map((lineText, idx) => `${snipLo + idx + 1}: ${lineText}`)
        .join('\n');
    }

    // Build the finding fingerprint
    const fingerprint = `${rule}::${posixRel}::${symbol}::${issueLine}`;

    const finding: StaticFinding = {
      findingId: `sonar_${fingerprint.replace(/[^a-z0-9]/gi, '_').toLowerCase().slice(0, 48)}`,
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
      sonarIssueUrl: `${hostUrl}/project/issues?id=${encodeURIComponent(projectKey)}&issues=${encodeURIComponent(firstIssue.key)}&open=${encodeURIComponent(firstIssue.key)}`,
      sonarType: firstIssue.type,
      sonarSeverity: firstIssue.severity,
      targetTestFile: publicTestFile,
    };

    candidates.push({
      finding,
      issueCount: issues.length,
      score,
      scoreBreakdown: scoreReasons.join(', '),
      publicTestFile,
    });
  }

  if (candidates.length === 0) {
    throw new Error(
      `No eligible SonarCloud candidates found after triage. Rejected: ${JSON.stringify(rejected)}`,
    );
  }

  // Sort deterministically
  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      a.finding.file.localeCompare(b.finding.file) ||
      a.finding.line - b.finding.line,
  );

  return {
    hostUrl,
    projectKey,
    branch,
    analyzedBranchSha,
    fetchedAt,
    totalOpenIssues: rawIssues.length,
    rejected,
    eligibleCandidates: candidates,
    selectedCandidate: candidates[0]!,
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
  const hostUrl = (options.hostUrl ?? 'https://sonarcloud.io').replace(/\/$/, '');
  const projectKey = options.projectKey ?? 'solnikhil_umami';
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
    token: options.token,
    branch: options.branch,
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
