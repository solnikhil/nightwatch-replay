import { redactSecrets } from './isolation.js';

export interface InterruptibleSleepOptions {
  readonly signal?: AbortSignal;
  readonly checkStop?: () => boolean;
  readonly onTick?: () => void | Promise<void>;
  readonly tickIntervalMs?: number;
}

export interface InterruptibleSleepResult {
  readonly completed: boolean;
  readonly interruptedBy: 'none' | 'signal' | 'stop_check';
}

function sleepChunk(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);

  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Sleeps for up to `ms` milliseconds without busy-looping, waking immediately
 * on `signal` abort and periodically invoking `onTick` / `checkStop`.
 */
export async function interruptibleSleep(
  ms: number,
  options: InterruptibleSleepOptions = {},
): Promise<InterruptibleSleepResult> {
  if (options.signal?.aborted) {
    return { completed: false, interruptedBy: 'signal' };
  }
  if (options.checkStop?.()) {
    return { completed: false, interruptedBy: 'stop_check' };
  }
  if (ms <= 0) {
    return { completed: true, interruptedBy: 'none' };
  }

  const tickIntervalMs = Math.max(50, options.tickIntervalMs ?? 15_000);
  const deadline = Date.now() + ms;

  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { completed: true, interruptedBy: 'none' };
    }
    const chunk = Math.min(remaining, tickIntervalMs);
    const slept = await sleepChunk(chunk, options.signal);
    if (!slept || options.signal?.aborted) {
      return { completed: false, interruptedBy: 'signal' };
    }
    if (options.onTick) {
      await options.onTick();
    }
    if (options.checkStop?.()) {
      return { completed: false, interruptedBy: 'stop_check' };
    }
  }
}

/**
 * Computes bounded exponential backoff delay in milliseconds.
 */
export function computeBackoffMs(attempt: number, baseMs: number, maxMs: number): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const safeBase = Math.max(0, baseMs);
  const safeMax = Math.max(safeBase, maxMs);
  const exponent = Math.min(20, safeAttempt - 1);
  return Math.min(safeMax, Math.round(safeBase * 2 ** exponent));
}

/**
 * Computes progressive poll delay for SonarCloud PR Automatic Analysis.
 * Avoids tight loops while still picking up newly analyzed PR heads promptly.
 */
export function computeSonarPrPollDelayMs(
  attemptIndex: number,
  baseIntervalMs: number,
  maxIntervalMs = 60_000,
): number {
  const safeBase = Math.max(0, baseIntervalMs);
  if (safeBase === 0) return 0;
  const safeMax = Math.max(safeBase, maxIntervalMs);
  // Gentle linear+stepped ramp: 1x, 1.25x, 1.5x, 2x, capped at maxIntervalMs
  const factor = Math.min(3, 1 + Math.max(0, attemptIndex) * 0.25);
  return Math.min(safeMax, Math.round(safeBase * factor));
}

/**
 * Parses an HTTP Retry-After header (seconds or HTTP-date) into milliseconds.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.ceil(secs * 1000) : null;
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return null;
}

/**
 * Parses X-RateLimit-Remaining / X-RateLimit-Reset headers (standard GitHub/API format).
 */
export function parseRateLimitResetWaitMs(
  headers: { get(name: string): string | null },
  nowMs: number = Date.now(),
): number | null {
  const remainingRaw = headers.get('x-ratelimit-remaining');
  const resetRaw = headers.get('x-ratelimit-reset');
  if (remainingRaw === null || resetRaw === null) return null;

  const remaining = Number(remainingRaw.trim());
  const resetEpochSec = Number(resetRaw.trim());
  if (!Number.isFinite(remaining) || !Number.isFinite(resetEpochSec)) return null;
  if (remaining > 0) return null;

  return Math.max(0, resetEpochSec * 1000 - nowMs + 1000);
}

export interface RateLimitedFetchOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly signal?: AbortSignal;
  readonly onRateLimitWait?: (waitMs: number, reason: string) => void | Promise<void>;
}

/**
 * Executes an HTTP fetch with bounded backoff on HTTP 429 / 503 responses,
 * honoring Retry-After and X-RateLimit-Reset headers without busy-looping.
 */
export async function fetchWithRateLimitBackoff(
  url: string,
  init: RequestInit = {},
  options: RateLimitedFetchOptions = {},
): Promise<Response> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxRetries = Math.max(0, options.maxRetries ?? 3);
  const baseDelayMs = options.baseDelayMs ?? 2_000;
  const maxDelayMs = options.maxDelayMs ?? 60_000;

  let lastResponse: Response | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (options.signal?.aborted) {
      throw new Error('HTTP request aborted before attempt.');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onOuterAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onOuterAbort, { once: true });

    let response: Response;
    try {
      response = await fetchFn(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onOuterAbort);
    }

    lastResponse = response;
    const isRateLimited = response.status === 429 || response.status === 503;
    if (!isRateLimited || attempt === maxRetries) {
      return response;
    }

    const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'));
    const resetWait = parseRateLimitResetWaitMs(response.headers);
    const backoff = computeBackoffMs(attempt + 1, baseDelayMs, maxDelayMs);
    const waitMs = Math.min(maxDelayMs, retryAfter ?? resetWait ?? backoff);

    if (options.onRateLimitWait) {
      await options.onRateLimitWait(
        waitMs,
        `HTTP ${response.status} from ${new URL(url).hostname}; backing off ${Math.ceil(waitMs / 1000)}s`,
      );
    }

    const slept = await interruptibleSleep(waitMs, { signal: options.signal });
    if (!slept.completed) {
      return response;
    }
  }

  return lastResponse!;
}

export interface ProviderLimitClassification {
  readonly isProviderLimit: boolean;
  readonly kind: 'usage_cap' | 'rate_limit' | 'none';
  readonly retryable: boolean;
  readonly suggestedWaitMs: number | null;
  readonly detail: string;
}

const HARD_USAGE_CAP_PATTERNS: readonly RegExp[] = [
  /usage\s+(?:cap|limit)/i,
  /out\s+of\s+(?:extra\s+)?usage/i,
  /hit\s+your\s+(?:usage\s+|session\s+|weekly\s+|daily\s+)?limit/i,
  /credit\s+balance\s+is\s+too\s+low/i,
  /insufficient\s+(?:quota|credits|balance)/i,
  /spending\s+limit\s+(?:reached|exceeded)/i,
  /quota\s+exceeded/i,
  /billing\s+(?:hard\s+)?limit/i,
  /plan\s+limit\s+reached/i,
];

const TRANSIENT_RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  /\b429\b/,
  /too\s+many\s+requests/i,
  /rate[\s_-]?limit(?:ed|ing)?/i,
  /overloaded_error/i,
  /temporarily\s+overloaded/i,
  /\b529\b/,
];

function extractSuggestedWaitMs(text: string): number | null {
  const secMatch = /(?:retry|try\s+again)\s+(?:after|in)\s+(\d+)\s*s(?:ec(?:ond)?s?)?/i.exec(text);
  if (secMatch) {
    const secs = Number(secMatch[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(600_000, secs * 1000);
    }
  }
  const minMatch = /(?:retry|try\s+again)\s+(?:after|in)\s+(\d+)\s*m(?:in(?:ute)?s?)?/i.exec(text);
  if (minMatch) {
    const mins = Number(minMatch[1]);
    if (Number.isFinite(mins) && mins > 0) {
      return Math.min(600_000, mins * 60_000);
    }
  }
  return null;
}

/**
 * Classifies Tirion / LLM provider error text into hard usage cap vs transient rate limit
 * so the overnight scheduler records it cleanly and pauses/stops rather than crashing
 * or falsely poisoning the task.
 */
export function classifyProviderLimitError(
  text: string | null | undefined,
): ProviderLimitClassification {
  const clean = redactSecrets(text ?? '').trim();
  if (!clean) {
    return {
      isProviderLimit: false,
      kind: 'none',
      retryable: false,
      suggestedWaitMs: null,
      detail: '',
    };
  }

  for (const pat of HARD_USAGE_CAP_PATTERNS) {
    if (pat.test(clean)) {
      return {
        isProviderLimit: true,
        kind: 'usage_cap',
        retryable: false,
        suggestedWaitMs: extractSuggestedWaitMs(clean),
        detail: clean.slice(0, 400),
      };
    }
  }

  const lower = clean.toLowerCase();
  if (lower.includes('limit reached') && lower.includes('resets')) {
    return {
      isProviderLimit: true,
      kind: 'usage_cap',
      retryable: false,
      suggestedWaitMs: extractSuggestedWaitMs(clean),
      detail: clean.slice(0, 400),
    };
  }

  for (const pat of TRANSIENT_RATE_LIMIT_PATTERNS) {
    if (pat.test(clean)) {
      return {
        isProviderLimit: true,
        kind: 'rate_limit',
        retryable: true,
        suggestedWaitMs: extractSuggestedWaitMs(clean) ?? 60_000,
        detail: clean.slice(0, 400),
      };
    }
  }

  return {
    isProviderLimit: false,
    kind: 'none',
    retryable: false,
    suggestedWaitMs: null,
    detail: '',
  };
}

export interface GitHubRateLimitClassification {
  readonly isRateLimited: boolean;
  readonly isSecondary: boolean;
  readonly suggestedWaitMs: number;
}

/**
 * Classifies GitHub CLI / REST / GraphQL rate-limit error messages.
 */
export function classifyGitHubRateLimitError(
  text: string | null | undefined,
): GitHubRateLimitClassification {
  const clean = (text ?? '').trim();
  if (!clean) {
    return { isRateLimited: false, isSecondary: false, suggestedWaitMs: 0 };
  }

  const lower = clean.toLowerCase();
  const isSecondary =
    /secondary\s+rate\s+limit/i.test(clean) || /abuse\s+detection/i.test(clean);
  const isPrimary =
    /api\s+rate\s+limit\s+exceeded/i.test(clean) ||
    /rate\s+limit\s+exceeded/i.test(clean) ||
    (lower.includes('rate limit') && (lower.includes('http 403') || lower.includes('http 429')));

  if (!isSecondary && !isPrimary) {
    return { isRateLimited: false, isSecondary: false, suggestedWaitMs: 0 };
  }

  const parsedWait = extractSuggestedWaitMs(clean);
  const defaultWait = isSecondary ? 120_000 : 60_000;
  return {
    isRateLimited: true,
    isSecondary,
    suggestedWaitMs: parsedWait ?? defaultWait,
  };
}
