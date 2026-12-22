import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ProtectedTestAudit, ProtectedTestSnapshot } from './types.js';

/**
 * Exact env keys permitted to cross from the controller into an isolated repair worker.
 * Controller-only publishing credentials (GH_TOKEN, GITHUB_TOKEN, SONAR_TOKEN, NPM_TOKEN, etc.)
 * are NEVER included and are explicitly rejected fail-closed.
 */
const ALLOWED_WORKER_ENV_KEYS = new Set<string>([
  'PATH',
  'Path',
  'PATHEXT',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'ComSpec',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOME',
  'USERNAME',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'NODE_ENV',
  'TZ',
  'LANG',
  'LC_ALL',
  'TERM',
  'TIRION_BUILD_PROVIDER_PROFILE',
  'TIRION_SESSION_COST_CAP_USD',
]);

const FORBIDDEN_SECRET_KEY_PATTERNS: readonly RegExp[] = [
  /token/i,
  /secret/i,
  /password/i,
  /passwd/i,
  /api[_-]?key/i,
  /auth/i,
  /credential/i,
  /private[_-]?key/i,
  /^GH_/i,
  /^GITHUB_/i,
  /^GITLAB_/i,
  /^SONAR/i,
  /^NPM_/i,
  /^AWS_/i,
  /^AZURE_/i,
  /^GCP_/i,
  /^GOOGLE_APPLICATION_CREDENTIALS$/i,
  /^DATABASE_URL$/i,
  /^REDIS_URL$/i,
  /^CLICKHOUSE_/i,
  /^OPENAI_API_KEY$/i,
  /^ANTHROPIC_API_KEY$/i,
  /^GEMINI_API_KEY$/i,
];

const FORBIDDEN_SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bgho_[A-Za-z0-9]{20,}\b/,
  /\bghs_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsqu_[A-Za-z0-9]{20,}\b/,
  /\bsqp_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bnpm_[A-Za-z0-9]{20,}\b/,
];

export class WorkerIsolationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'WorkerIsolationError';
    this.code = code;
  }
}

export function isForbiddenCredentialKey(key: string): boolean {
  return FORBIDDEN_SECRET_KEY_PATTERNS.some((re) => re.test(key));
}

/**
 * Constructs a minimal allowlisted environment for isolated worker subprocesses (e.g. Tirion).
 * Strips all controller-only publishing credentials and verifies fail-closed invariants.
 */
export function buildIsolatedWorkerEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  overrides: Record<string, string | undefined> = {},
): Record<string, string> {
  const out: Record<string, string> = {};

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (!ALLOWED_WORKER_ENV_KEYS.has(key)) continue;
    if (isForbiddenCredentialKey(key)) continue;
    out[key] = value;
  }

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete out[key];
      continue;
    }
    if (isForbiddenCredentialKey(key)) {
      throw new WorkerIsolationError(
        'FORBIDDEN_WORKER_ENV_KEY',
        `Refused to pass forbidden credential env key "${key}" to isolated worker.`,
      );
    }
    if (!ALLOWED_WORKER_ENV_KEYS.has(key)) {
      throw new WorkerIsolationError(
        'UNALLOWED_WORKER_ENV_KEY',
        `Refused to pass non-allowlisted env key "${key}" to isolated worker.`,
      );
    }
    out[key] = value;
  }

  // Always enforce UTC in worker runs so host TZ never skews date calculations.
  out.TZ = overrides.TZ ?? 'UTC';

  assertWorkerEnvFailClosed(out);
  return out;
}

/**
 * Fail-closed assertion that an environment dictionary contains zero forbidden credential keys
 * or token-shaped values before spawning an isolated worker process.
 */
export function assertWorkerEnvFailClosed(env: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (isForbiddenCredentialKey(key)) {
      throw new WorkerIsolationError(
        'CREDENTIAL_LEAK_BLOCKED',
        `Fail-closed isolation blocked worker launch: forbidden key "${key}" present.`,
      );
    }
    if (!ALLOWED_WORKER_ENV_KEYS.has(key)) {
      throw new WorkerIsolationError(
        'UNALLOWED_KEY_BLOCKED',
        `Fail-closed isolation blocked worker launch: non-allowlisted key "${key}" present.`,
      );
    }
    for (const pat of FORBIDDEN_SECRET_VALUE_PATTERNS) {
      if (pat.test(value)) {
        throw new WorkerIsolationError(
          'CREDENTIAL_VALUE_LEAK_BLOCKED',
          `Fail-closed isolation blocked worker launch: secret-shaped token detected in env key "${key}".`,
        );
      }
    }
  }
}

/**
 * Validates that an evidence directory sits strictly OUTSIDE the editable worktree directory.
 * Fails closed if the evidence path is equal to or nested inside the worktree.
 */
export function assertEvidenceOutsideWorktree(evidenceDir: string, worktreeDir: string): void {
  const resolvedEvidence = path.resolve(evidenceDir);
  const resolvedWorktree = path.resolve(worktreeDir);
  const rel = path.relative(resolvedWorktree, resolvedEvidence);
  const insideWorktree = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  if (insideWorktree) {
    throw new WorkerIsolationError(
      'EVIDENCE_INSIDE_WORKTREE',
      `Fail-closed isolation violation: evidence dir "${resolvedEvidence}" must live outside editable worktree "${resolvedWorktree}".`,
    );
  }
}

export function isTestFilePath(relativePosixPath: string): boolean {
  const norm = relativePosixPath.replace(/\\/g, '/');
  return (
    /(^|\/)[^/]+\.(test|spec)\.[cm]?[jt]sx?$/i.test(norm) ||
    /(^|\/)__tests__\//i.test(norm) ||
    /^tests\//i.test(norm)
  );
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', 'coverage']);

function walkFiles(rootDir: string, currentDir: string, results: string[]): void {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(rootDir, fullPath, results);
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      results.push(rel);
    }
  }
}

export function sha256File(filePath: string): string {
  const data = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function sha256String(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * Captures SHA-256 digests of every pre-existing test file in the worktree before repair begins.
 */
export function snapshotProtectedTests(worktreeDir: string): ProtectedTestSnapshot {
  const allFiles: string[] = [];
  walkFiles(worktreeDir, worktreeDir, allFiles);

  const testFiles = allFiles.filter(isTestFilePath).sort((a, b) => a.localeCompare(b));
  const files: Record<string, string> = {};
  for (const rel of testFiles) {
    files[rel] = sha256File(path.join(worktreeDir, rel));
  }

  const canonical = JSON.stringify(files);
  return {
    worktreeDir: path.resolve(worktreeDir),
    capturedAt: new Date().toISOString(),
    files,
    digest: sha256String(canonical),
  };
}

/**
 * Verifies protected-test invariants after worker execution:
 * - Pre-existing test files MUST NOT be modified or deleted (fail closed).
 * - Newly created (additive) test files ARE allowed and returned for verification & audit.
 */
export function verifyProtectedTestsIntegrity(
  worktreeDir: string,
  snapshot: ProtectedTestSnapshot,
): ProtectedTestAudit {
  const currentAllFiles: string[] = [];
  walkFiles(worktreeDir, worktreeDir, currentAllFiles);
  const currentTestFiles = new Set(currentAllFiles.filter(isTestFilePath));

  const modifiedFiles: string[] = [];
  const deletedFiles: string[] = [];

  for (const [rel, expectedHash] of Object.entries(snapshot.files)) {
    const absPath = path.join(worktreeDir, rel);
    if (!fs.existsSync(absPath)) {
      deletedFiles.push(rel);
      continue;
    }
    const actualHash = sha256File(absPath);
    if (actualHash !== expectedHash) {
      modifiedFiles.push(rel);
    }
  }

  const additiveTestFiles: string[] = [];
  for (const rel of currentTestFiles) {
    if (!(rel in snapshot.files)) {
      additiveTestFiles.push(rel);
    }
  }
  additiveTestFiles.sort((a, b) => a.localeCompare(b));

  const passed = modifiedFiles.length === 0 && deletedFiles.length === 0;
  return {
    passed,
    preExistingCount: Object.keys(snapshot.files).length,
    modifiedFiles: modifiedFiles.sort((a, b) => a.localeCompare(b)),
    deletedFiles: deletedFiles.sort((a, b) => a.localeCompare(b)),
    additiveTestFiles,
    snapshotDigest: snapshot.digest,
  };
}

/**
 * Redacts obvious credential tokens from arbitrary log strings so secrets are never written or printed.
 */
export function redactSecrets(text: string): string {
  let cleaned = text;
  for (const pat of FORBIDDEN_SECRET_VALUE_PATTERNS) {
    cleaned = cleaned.replace(new RegExp(pat.source, 'g'), '[REDACTED_SECRET]');
  }
  return cleaned;
}

const TIMING_ASSERTION_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'performance_now', pattern: /\bperformance\s*\.\s*now\s*\(/ },
  { label: 'performance_mark_or_measure', pattern: /\bperformance\s*\.\s*(?:mark|measure)\s*\(/ },
  { label: 'perf_hooks_import', pattern: /from\s+['"](?:node:)?perf_hooks['"]/ },
  { label: 'process_hrtime', pattern: /\bprocess\s*\.\s*hrtime(?:\s*\.\s*bigint)?\s*\(/ },
  { label: 'date_now', pattern: /\bDate\s*\.\s*now\s*\(/ },
  { label: 'new_date_gettime', pattern: /\bnew\s+Date\s*\(\s*\)\s*\.\s*(?:getTime|valueOf)\s*\(/ },
  { label: 'console_time', pattern: /\bconsole\s*\.\s*time(?:End|Log)?\s*\(/ },
];

export interface TimingAssertionCheckResult {
  readonly ok: boolean;
  readonly timingAssertionsDetected: boolean;
  readonly matches: readonly string[];
  readonly reason: string | null;
}

/**
 * Verifies a PR additive test file is deterministic and contains NO wall-clock
 * or `performance.now()` timing assertions. Timing checks belong in frozen
 * controller evidence only and are never committed into PR diffs.
 */
export function validatePrAdditiveTestNoTimingAssertions(
  testSource: string,
): TimingAssertionCheckResult {
  const matches: string[] = [];
  for (const rule of TIMING_ASSERTION_PATTERNS) {
    if (rule.pattern.test(testSource)) {
      matches.push(rule.label);
    }
  }
  if (matches.length > 0) {
    return {
      ok: false,
      timingAssertionsDetected: true,
      matches,
      reason: `PR additive test contains forbidden timing/wall-clock assertion(s): ${matches.join(', ')}. Timing checks must stay in frozen controller evidence only.`,
    };
  }
  return {
    ok: true,
    timingAssertionsDetected: false,
    matches: [],
    reason: null,
  };
}
