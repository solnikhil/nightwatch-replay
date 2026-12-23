import { redactSecrets } from './isolation.js';
import {
  computeSonarPrPollDelayMs,
  fetchWithRateLimitBackoff,
  interruptibleSleep,
} from './rate-limit.js';
import type { SonarGateResult } from './types.js';
import type { SonarSettings } from './sonar-settings.js';

export interface SonarGateOptions {
  /** Controller-only Sonar host URL (e.g. https://sonarcloud.io or self-hosted SonarQube). */
  readonly hostUrl?: string;
  /** Already resolved by the controller. */
  readonly settings?: SonarSettings;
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

function prGateUrl(hostUrl: string, projectKey: string, pr: string): string {
  const url = new URL(`${hostUrl}/api/qualitygates/project_status`);
  url.searchParams.set('projectKey', projectKey);
  url.searchParams.set('pullRequest', pr);
  return url.toString();
}

async function readPrGate(host: string, project: string, pr: string, get: (url: string) => Promise<Response>): Promise<SonarQualityGateResponse> {
  const response = await get(prGateUrl(host, project, pr));
  if (!response.ok) throw new Error(`Sonar PR gate returned HTTP ${response.status}`);
  const body = (await response.json()) as SonarQualityGateResponse | null;
  if (!['OK', 'ERROR', 'WARN', 'NONE'].includes(body?.projectStatus?.status ?? '')) {
    throw new Error('invalid Sonar PR gate response: expected projectStatus.status');
  }
  return body!;
}

/** Prove access with an actual PR gate read, not a branch endpoint or an HTTP 404. */
export async function probeSonarPrGate(settings: SonarSettings, options: {
  readonly pullRequestKey?: string;
  readonly fetchImpl?: typeof fetch;
} = {}): Promise<string> {
  const { sonarHostUrl: host, sonarProjectKey: project, sonarToken: token } = settings;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const signal = AbortSignal.timeout(10_000);
  const get = async (url: string) => {
    const response = await (options.fetchImpl ?? fetch)(url, { method: 'GET', headers, signal });
    if (!response.ok) throw new Error(`Sonar PR API returned HTTP ${response.status}`);
    return response;
  };
  let pr = options.pullRequestKey;
  try {
    if (!pr) {
      const url = new URL(`${host}/api/project_pull_requests/list`);
      url.searchParams.set('project', project);
      const body = (await (await get(url.toString())).json()) as SonarPrListResponse;
      const rows = body?.pullRequests;
      if (!Array.isArray(rows)) throw new Error('invalid Sonar PR list response');
      const known = rows.find((row) => row?.key && (row.analysisDate || row.commit?.sha || (row.status?.qualityGateStatus && row.status.qualityGateStatus !== 'NONE')));
      pr = String(known?.key ?? rows.find((row) => row?.key)?.key ?? '');
      if (!pr) throw new Error('no PR available to probe; supply --sonar-pr for an existing PR');
    }
    await readPrGate(host, project, pr, get);
    return pr;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(redactSecrets(token ? message.replaceAll(token, '[redacted]') : message));
  }
}

function shouldRetryAttempt(result: SonarGateResult): boolean {
  return (
    result.status === 'not_checked' || !result.commitBound ||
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
    const body = await readPrGate(hostUrl, projectKey, pullRequestKey, (url) => rateLimitedGet(url, baseHeaders));
    const gateStatus = body.projectStatus!.status!;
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
    const message = err instanceof Error ? err.message : String(err);
    const safeMsg = redactSecrets(token ? message.replaceAll(token, '[redacted]') : message);
    return {
      status: 'not_checked',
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
 * - If the gate cannot be read, status is `not_checked`; a valid response without usable analysis
 *   is `unavailable`. Both keep the candidate in draft.
 * - Only an explicit `OK` quality gate from an available PR analysis graph yields `ready`.
 * - token is OPTIONAL: public SonarCloud projects work without authentication.
 */
export async function evaluateSonarPrCandidateGate(
  options: SonarGateOptions = {},
): Promise<SonarGateResult> {
  const checkedAt = new Date().toISOString();
  const { settings } = options;
  const hostUrl = settings ? settings.sonarHostUrl : options.hostUrl?.trim() || process.env['SONAR_HOST_URL']?.trim() || null;
  const projectKey = settings ? settings.sonarProjectKey : options.projectKey?.trim() || process.env['SONAR_PROJECT_KEY']?.trim() || null;
  const token = settings ? settings.sonarToken ?? null : options.token?.trim() || process.env['SONAR_TOKEN']?.trim() || null;
  const pullRequestKey = options.pullRequestKey?.trim() || null;
  const expectedHeadCommit = options.expectedHeadCommit?.trim() || null;
  const pollAttempts = Math.max(1, options.pollAttempts ?? 1);
  const pollIntervalMs = options.pollIntervalMs ?? 5000;
  const timeoutMs = options.timeoutMs ?? 8000;

  // hostUrl and projectKey are required; token is optional
  if (!hostUrl || !projectKey) {
    const missing: string[] = [];
    if (!hostUrl) missing.push('SONAR_HOST_URL');
    if (!projectKey) missing.push('SONAR_PROJECT_KEY');
    return {
      status: 'not_checked',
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
      status: 'not_checked',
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
        status: 'not_checked',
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

    // Retry an unreadable gate or incomplete analysis while more attempts remain.
    if (attempt < pollAttempts - 1 && shouldRetryAttempt(lastResult) && !options.signal?.aborted) {
      continue;
    }
    break;
  }

  return lastResult;
}
