import { redactSecrets } from './isolation.js';
import type { SonarGateResult } from './types.js';

export interface SonarGateOptions {
  /** Controller-only Sonar host URL (e.g. https://sonarcloud.io or self-hosted SonarQube). */
  readonly hostUrl?: string;
  /** Controller-only Sonar project key. */
  readonly projectKey?: string;
  /** Controller-only Sonar token (NEVER passed to repair workers or printed). */
  readonly token?: string;
  /** Optional PR key for PR candidate analysis graph lookup. */
  readonly pullRequestKey?: string;
  /** Expected candidate head commit SHA that Sonar analysis MUST be bound to before readiness. */
  readonly expectedHeadCommit?: string;
  /** Request timeout in ms (default 8000). */
  readonly timeoutMs?: number;
  /** Optional custom fetch implementation for unit testing. */
  readonly fetchImpl?: typeof fetch;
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

/**
 * Evaluates Sonar PR candidate analysis graph using controller-only credentials.
 *
 * Fail-closed rule:
 * - Whenever Sonar is unconfigured, unreachable, lacks a PR candidate analysis graph,
 *   or fails authentication/network, status is `unavailable` (`graphAvailable: false`)
 *   and `recommendedPrState` stays `draft`.
 * - Only an explicit `OK` quality gate from an available PR analysis graph yields `ready`.
 */
export async function evaluateSonarPrCandidateGate(
  options: SonarGateOptions = {},
): Promise<SonarGateResult> {
  const checkedAt = new Date().toISOString();
  const hostUrl = options.hostUrl?.trim() || process.env.SONAR_HOST_URL?.trim() || null;
  const projectKey = options.projectKey?.trim() || process.env.SONAR_PROJECT_KEY?.trim() || null;
  const token = options.token?.trim() || process.env.SONAR_TOKEN?.trim() || null;
  const pullRequestKey = options.pullRequestKey?.trim() || null;
  const expectedHeadCommit = options.expectedHeadCommit?.trim() || null;

  if (!hostUrl || !projectKey || !token) {
    const missing: string[] = [];
    if (!hostUrl) missing.push('SONAR_HOST_URL');
    if (!projectKey) missing.push('SONAR_PROJECT_KEY');
    if (!token) missing.push('SONAR_TOKEN');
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
      reason:
        'Local-only candidate has no published PR key for Sonar PR candidate analysis graph; PR candidate kept in draft state.',
      recommendedPrState: 'draft',
      checkedAt,
    };
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000);

  try {
    const url = new URL('/api/qualitygates/project_status', hostUrl);
    url.searchParams.set('projectKey', projectKey);
    url.searchParams.set('pullRequest', pullRequestKey);

    const basicAuth = Buffer.from(`${token}:`, 'utf8').toString('base64');
    const resp = await fetchFn(url.toString(), {
      method: 'GET',
      headers: {
        Authorization: `Basic ${basicAuth}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });

    if (!resp.ok) {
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
        reason: `Sonar PR candidate analysis graph unavailable (HTTP ${resp.status}); PR candidate kept in draft state.`,
        recommendedPrState: 'draft',
        checkedAt,
      };
    }

    const body = (await resp.json()) as SonarQualityGateResponse;
    const gateStatus = body.projectStatus?.status ?? null;
    const analyzedCommitSha = body.revision?.trim() || body.commitSha?.trim() || null;

    if (!gateStatus || gateStatus === 'NONE') {
      return {
        status: 'unavailable',
        graphAvailable: false,
        commitBound: false,
        expectedHeadCommit,
        analyzedCommitSha,
        hostUrl,
        projectKey,
        pullRequestKey,
        qualityGateStatus: gateStatus,
        reason:
          'Sonar returned no PR candidate analysis graph (status NONE); PR candidate kept in draft state.',
        recommendedPrState: 'draft',
        checkedAt,
      };
    }

    // Fail closed if expectedHeadCommit is provided and Sonar analysis is unbound or stale
    const commitBound =
      expectedHeadCommit !== null
        ? analyzedCommitSha !== null && analyzedCommitSha === expectedHeadCommit
        : analyzedCommitSha !== null;

    if (gateStatus === 'OK' && !commitBound) {
      return {
        status: 'unavailable',
        graphAvailable: true,
        commitBound: false,
        expectedHeadCommit,
        analyzedCommitSha,
        hostUrl,
        projectKey,
        pullRequestKey,
        qualityGateStatus: gateStatus,
        reason: `Sonar quality gate OK is not bound to candidate headCommit (${expectedHeadCommit ?? 'unspecified'} vs analyzed ${analyzedCommitSha ?? 'missing'}); PR candidate kept in draft state.`,
        recommendedPrState: 'draft',
        checkedAt,
      };
    }

    if (gateStatus === 'OK') {
      return {
        status: 'passed',
        graphAvailable: true,
        commitBound: true,
        expectedHeadCommit,
        analyzedCommitSha,
        hostUrl,
        projectKey,
        pullRequestKey,
        qualityGateStatus: gateStatus,
        reason: 'Sonar PR candidate quality gate passed (OK) and commit-bound to candidate head.',
        recommendedPrState: 'ready',
        checkedAt,
      };
    }

    return {
      status: 'failed',
      graphAvailable: true,
      commitBound,
      expectedHeadCommit,
      analyzedCommitSha,
      hostUrl,
      projectKey,
      pullRequestKey,
      qualityGateStatus: gateStatus,
      reason: `Sonar PR candidate quality gate reported ${gateStatus}; PR candidate kept in draft state.`,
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
      reason: `Sonar PR candidate analysis graph unreachable (${safeMsg}); PR candidate kept in draft state.`,
      recommendedPrState: 'draft',
      checkedAt,
    };
  } finally {
    clearTimeout(timeout);
  }
}
