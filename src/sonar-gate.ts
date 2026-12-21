import { redactSecrets } from './isolation.js';
import {
  computeSonarPrPollDelayMs,
  fetchWithRateLimitBackoff,
  interruptibleSleep,
} from './rate-limit.js';
import type { SonarGateResult } from './types.js';

export interface SonarGateOptions {
  /** Controller-only Sonar host URL (e.g. https://sonarcloud.io or self-hosted SonarQube). */
  readonly hostUrl?: string;
  /** Controller-only Sonar project key. */
  readonly projectKey?: string;
  /**
   * Controller-only Sonar token (NEVER passed to repair workers or printed).
   * OPTIONAL — public SonarCloud projects work without a token.
   */
  readonly token?: string;
  /** Optional PR key for PR candidate analysis graph lookup. */
  readonly pullRequestKey?: string;
  /** Expected candidate head commit SHA that Sonar analysis MUST be bound to before readiness. */
  readonly expectedHeadCommit?: string;
  /** Request timeout in ms per attempt (default 8000). */
  readonly timeoutMs?: number;
  /** Optional custom fetch implementation for unit testing. */
  readonly fetchImpl?: typeof fetch;
  /** Number of evaluation attempts when polling for fresh Automatic Analysis (default 1). */
  readonly pollAttempts?: number;
  /** Base delay between poll attempts in ms (default 5000); progressively backed off when polling. */
  readonly pollIntervalMs?: number;
  /** Optional initial wait before the first PR poll to respect SonarCloud Automatic Analysis startup delay. */
  readonly initialDelayMs?: number;
  /** Optional AbortSignal to stop polling cleanly on shift shutdown or task timeout. */
  readonly signal?: AbortSignal;
  /** Optional callback invoked when waiting due to HTTP 429/503 rate limits. */
  readonly onRateLimitWait?: (waitMs: number, reason: string) => void | Promise<void>;
}

interface SonarPrListEntry {
  readonly key?: string | number;
  readonly analysisDate?: string;
  readonly commit?: { readonly sha?: string };
  readonly status?: { readonly qualityGateStatus?: string };
}

interface SonarPrListResponse {
  readonly pullRequests?: readonly SonarPrListEntry[];
}

interface SonarIssuesCountResponse {
  readonly total?: number;
}

interface SonarQualityGateResponse {
  readonly projectStatus?: {
    readonly status?: string;
    readonly conditions?: readonly {
      readonly status?: string;
      readonly metricKey?: string;
    }[];
  };
  readonly revision?: string;
  readonly commitSha?: string;
}

function shouldRetryAttempt(result: SonarGateResult): boolean {
  // Retry only when analysis is still pending — no gate status yet, NONE, or SHA not bound
  return (
    !result.commitBound ||
    !result.qualityGateStatus ||
    result.qualityGateStatus === 'NONE'
  );
}

/**
 * Executes a single Sonar gate evaluation attempt.
 * Makes up to 3 HTTP calls: project_pull_requests/list, qualitygates/project_status,
 * and optionally issues/search (non-fatal).
 */
async function executeOnceAttempt(params: {
  hostUrl: string;
  projectKey: string;
  token: string | null;
  pullRequestKey: string;
  expectedHeadCommit: string | null;
  fetchFn: typeof fetch;
  timeoutMs: number;
  checkedAt: string;
  signal?: AbortSignal;
  onRateLimitWait?: (waitMs: number, reason: string) => void | Promise<void>;
  isMockFetch: boolean;
}): Promise<SonarGateResult> {
  const {
    hostUrl,
    projectKey,
    token,
    pullRequestKey,
    expectedHeadCommit,
    fetchFn,
    timeoutMs,
    checkedAt,
    signal,
    onRateLimitWait,
    isMockFetch,
  } = params;

  // Declared outside try so catch block can reference it
  let prAnalysisDate: string | null = null;

  const rateLimitedGet = (url: string, headers: Record<string, string>) =>
    fetchWithRateLimitBackoff(
      url,
      { method: 'GET', headers },
      {
        fetchImpl: fetchFn,
        timeoutMs,
        maxRetries: 2,
        baseDelayMs: isMockFetch ? 10 : 2_000,
        maxDelayMs: 60_000,
        signal,
        onRateLimitWait,
      },
    );

  try {
    // Build auth headers — token is optional (public SonarCloud projects work without it)
    const authHeaders: Record<string, string> = {};
    if (token) {
      authHeaders['Authorization'] = `Bearer ${token}`;
    }
    const baseHeaders = { ...authHeaders, Accept: 'application/json' };

    // ── Step 1: Try /api/project_pull_requests/list (graceful fallback on failure) ──
    let prCommitSha: string | null = null;
    let prGateStatus: string | null = null;

    try {
      const prListUrl = new URL('/api/project_pull_requests/list', hostUrl);
      prListUrl.searchParams.set('project', projectKey);
      const prListResp = await rateLimitedGet(prListUrl.toString(), baseHeaders);
      if (prListResp.ok) {
        const prListBody = (await prListResp.json()) as SonarPrListResponse;
        if (Array.isArray(prListBody?.pullRequests)) {
          const prEntry = prListBody.pullRequests.find(
            (pr) => String(pr.key) === String(pullRequestKey),
          );
          if (prEntry) {
            prCommitSha = prEntry.commit?.sha ?? null;
            prGateStatus = prEntry.status?.qualityGateStatus ?? null;
            prAnalysisDate = prEntry.analysisDate ?? null;
          }
        }
      }
      // If 404, non-ok, or no pullRequests array → fall through gracefully
    } catch {
      // Network/abort error on project_pull_requests/list — fall through gracefully
    }

    // ── Step 2: /api/qualitygates/project_status (required) ──
    const gateUrl = new URL('/api/qualitygates/project_status', hostUrl);
    gateUrl.searchParams.set('projectKey', projectKey);
    gateUrl.searchParams.set('pullRequest', pullRequestKey);

    const gateResp = await rateLimitedGet(gateUrl.toString(), baseHeaders);

    if (!gateResp.ok) {
      return {
        status: 'unavailable',
        graphAvailable: false,
        commitBound: false,
        expectedHeadCommit,
        analyzedCommitSha: null,
        hostUrl,
        projectKey,
        pullRequestKey,
        qualityGateStatus: null,
        newIssuesCount: null,
        analysisDate: prAnalysisDate,
        reason: `Sonar PR candidate analysis graph unavailable (HTTP ${gateResp.status}); PR candidate kept in draft state.`,
        recommendedPrState: 'draft',
        checkedAt,
      };
    }

    const body = (await gateResp.json()) as SonarQualityGateResponse;
    const gateStatus = body.projectStatus?.status ?? null;
    const fallbackSha = body.revision?.trim() || body.commitSha?.trim() || null;

    // ── Step 3: Derive effective values ──
    const analyzedCommitSha: string | null = prCommitSha ?? fallbackSha;
    const effectiveGateStatus: string | null =
      gateStatus && gateStatus !== 'NONE'
        ? gateStatus
        : (prGateStatus ?? gateStatus ?? null);

    // ── Step 4: Try /api/issues/search (non-fatal) ──
    let newIssuesCount: number | null = null;
    try {
      const issuesUrl = new URL('/api/issues/search', hostUrl);
      issuesUrl.searchParams.set('componentKeys', projectKey);
      issuesUrl.searchParams.set('pullRequest', pullRequestKey);
      issuesUrl.searchParams.set('resolved', 'false');
      issuesUrl.searchParams.set('ps', '1');
      const issuesResp = await rateLimitedGet(issuesUrl.toString(), baseHeaders);
      if (issuesResp.ok) {
        const issuesBody = (await issuesResp.json()) as SonarIssuesCountResponse;
        if (typeof issuesBody?.total === 'number') {
          newIssuesCount = issuesBody.total;
        }
      }
    } catch {
      // Non-fatal — issues/search failure does not block the verdict
    }

    // ── Step 5: SHA-bound check ──
    const commitBound =
      expectedHeadCommit !== null
        ? analyzedCommitSha === expectedHeadCommit
        : analyzedCommitSha !== null;

    // ── Step 6: Fail-closed verdict ──

    if (!effectiveGateStatus || effectiveGateStatus === 'NONE') {
      return {
        status: 'unavailable',
        graphAvailable: false,
        commitBound: false,
        expectedHeadCommit,
        analyzedCommitSha,
        hostUrl,
        projectKey,
        pullRequestKey,
        qualityGateStatus: effectiveGateStatus,
        newIssuesCount,
        analysisDate: prAnalysisDate,
        reason: 'Sonar returned no PR candidate analysis graph (status NONE); PR candidate kept in draft state.',
        recommendedPrState: 'draft',
        checkedAt,
      };
    }

    if (effectiveGateStatus === 'OK' && !commitBound) {
      return {
        status: 'unavailable',
        graphAvailable: true,
        commitBound: false,
        expectedHeadCommit,
        analyzedCommitSha,
        hostUrl,
        projectKey,
        pullRequestKey,
        qualityGateStatus: effectiveGateStatus,
        newIssuesCount,
        analysisDate: prAnalysisDate,
        reason: `Sonar quality gate OK is not bound to candidate headCommit (${expectedHeadCommit ?? 'unspecified'} vs analyzed ${analyzedCommitSha ?? 'missing'}); PR candidate kept in draft state.`,
        recommendedPrState: 'draft',
        checkedAt,
      };
    }

    if (
      effectiveGateStatus === 'OK' &&
      commitBound &&
      (newIssuesCount === null || newIssuesCount === 0)
    ) {
      return {
        status: 'passed',
        graphAvailable: true,
        commitBound: true,
        expectedHeadCommit,
        analyzedCommitSha,
        hostUrl,
        projectKey,
        pullRequestKey,
        qualityGateStatus: effectiveGateStatus,
        newIssuesCount,
        analysisDate: prAnalysisDate,
        reason: 'Sonar PR candidate quality gate passed (OK) and commit-bound to candidate head.',
        recommendedPrState: 'ready',
        checkedAt,
      };
    }

    if (effectiveGateStatus === 'ERROR' || (newIssuesCount !== null && newIssuesCount > 0)) {
      return {
        status: 'failed',
        graphAvailable: true,
        commitBound,
        expectedHeadCommit,
        analyzedCommitSha,
        hostUrl,
        projectKey,
        pullRequestKey,
        qualityGateStatus: effectiveGateStatus,
        newIssuesCount,
        analysisDate: prAnalysisDate,
        reason: `Sonar PR candidate quality gate reported ${effectiveGateStatus}${newIssuesCount !== null && newIssuesCount > 0 ? ` with ${newIssuesCount} new issue(s)` : ''}; PR candidate kept in draft state.`,
        recommendedPrState: 'draft',
        checkedAt,
      };
    }

    // Any other non-OK, non-ERROR status (e.g. WARN, pending) → unavailable
    return {
      status: 'unavailable',
      graphAvailable: true,
      commitBound,
      expectedHeadCommit,
      analyzedCommitSha,
      hostUrl,
      projectKey,
      pullRequestKey,
      qualityGateStatus: effectiveGateStatus,
      newIssuesCount,
      analysisDate: prAnalysisDate,
      reason: `Sonar PR candidate quality gate reported ${effectiveGateStatus}; PR candidate kept in draft state.`,
      recommendedPrState: 'draft',
      checkedAt,
    };
  } catch (err) {
    const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
    return {
      status: 'unavailable',
      graphAvailable: false,
      commitBound: false,
      expectedHeadCommit,
      analyzedCommitSha: null,
      hostUrl,
      projectKey,
      pullRequestKey,
      qualityGateStatus: null,
      newIssuesCount: null,
      analysisDate: prAnalysisDate ?? null,
      reason: `Sonar PR candidate analysis graph unreachable (${safeMsg}); PR candidate kept in draft state.`,
      recommendedPrState: 'draft',
      checkedAt,
    };
  }
}

/**
 * Evaluates Sonar PR candidate analysis graph using controller-only credentials.
 *
 * Fail-closed rule:
 * - Whenever Sonar is unconfigured, unreachable, lacks a PR candidate analysis graph,
 *   or fails authentication/network, status is `unavailable` (`graphAvailable: false`)
 *   and `recommendedPrState` stays `draft`.
 * - Only an explicit `OK` quality gate from an available PR analysis graph yields `ready`.
 * - token is OPTIONAL: public SonarCloud projects work without authentication.
 */
export async function evaluateSonarPrCandidateGate(
  options: SonarGateOptions = {},
): Promise<SonarGateResult> {
  const checkedAt = new Date().toISOString();
  const hostUrl = options.hostUrl?.trim() || process.env['SONAR_HOST_URL']?.trim() || null;
  const projectKey = options.projectKey?.trim() || process.env['SONAR_PROJECT_KEY']?.trim() || null;
  // token is optional — omit for public SonarCloud projects
  const token = options.token?.trim() || process.env['SONAR_TOKEN']?.trim() || null;
  const pullRequestKey = options.pullRequestKey?.trim() || null;
  const expectedHeadCommit = options.expectedHeadCommit?.trim() || null;
  const pollAttempts = options.pollAttempts ?? 1;
  const pollIntervalMs = options.pollIntervalMs ?? 5000;
  const timeoutMs = options.timeoutMs ?? 8000;

  // hostUrl and projectKey are required; token is optional
  if (!hostUrl || !projectKey) {
    const missing: string[] = [];
    if (!hostUrl) missing.push('SONAR_HOST_URL');
    if (!projectKey) missing.push('SONAR_PROJECT_KEY');
    return {
      status: 'unavailable',
      graphAvailable: false,
      commitBound: false,
      expectedHeadCommit,
      analyzedCommitSha: null,
      hostUrl,
      projectKey,
      pullRequestKey,
      qualityGateStatus: null,
      newIssuesCount: null,
      analysisDate: null,
      reason: `Sonar PR candidate analysis graph unavailable (missing controller config: ${missing.join(', ')}); PR candidate kept in draft state.`,
      recommendedPrState: 'draft',
      checkedAt,
    };
  }

  if (!pullRequestKey) {
    return {
      status: 'unavailable',
      graphAvailable: false,
      commitBound: false,
      expectedHeadCommit,
      analyzedCommitSha: null,
      hostUrl,
      projectKey,
      pullRequestKey: null,
      qualityGateStatus: null,
      newIssuesCount: null,
      analysisDate: null,
      reason: 'Local-only candidate has no published PR key for Sonar PR candidate analysis graph; PR candidate kept in draft state.',
      recommendedPrState: 'draft',
      checkedAt,
    };
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const isMockFetch = options.fetchImpl !== undefined;
  const initialDelayMs = options.initialDelayMs ?? 0;

  if (initialDelayMs > 0) {
    const waited = await interruptibleSleep(initialDelayMs, { signal: options.signal });
    if (!waited.completed) {
      return {
        status: 'unavailable',
        graphAvailable: false,
        commitBound: false,
        expectedHeadCommit,
        analyzedCommitSha: null,
        hostUrl,
        projectKey,
        pullRequestKey,
        qualityGateStatus: null,
        newIssuesCount: null,
        analysisDate: null,
        reason: 'Sonar PR gate poll interrupted before initial check; PR candidate kept in draft state.',
        recommendedPrState: 'draft',
        checkedAt: new Date().toISOString(),
      };
    }
  }

  let lastResult!: SonarGateResult;

  for (let attempt = 0; attempt < pollAttempts; attempt++) {
    if (attempt > 0) {
      const delayMs = isMockFetch
        ? pollIntervalMs
        : computeSonarPrPollDelayMs(attempt - 1, pollIntervalMs, 60_000);
      const waited = await interruptibleSleep(delayMs, { signal: options.signal });
      if (!waited.completed) {
        break;
      }
    }

    lastResult = await executeOnceAttempt({
      hostUrl,
      projectKey,
      token,
      pullRequestKey,
      expectedHeadCommit,
      fetchFn,
      timeoutMs,
      checkedAt: new Date().toISOString(),
      signal: options.signal,
      onRateLimitWait: options.onRateLimitWait,
      isMockFetch,
    });

    // Only retry when analysis is still pending and more attempts remain
    if (attempt < pollAttempts - 1 && shouldRetryAttempt(lastResult) && !options.signal?.aborted) {
      continue;
    }
    break;
  }

  return lastResult;
}
