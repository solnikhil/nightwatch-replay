/**
 * Service limits (Claude, GitHub, SonarQube). A limit is not a job failure: the tool throws `ServiceLimitError`,
 * the crew stores a "not before" time for that service and gives the job back. Every pause is kept for the report.
 */
import fs from 'node:fs';
import path from 'node:path';
import { classifyGitHubRateLimitError, classifyProviderLimitError } from '../rate-limit.js';
import { appendLine } from './append.js';

export type Service = 'claude' | 'github' | 'sonarqube';

/** Used when the service names no wait. A usage cap rarely lifts within minutes. */
const USAGE_CAP_WAIT_MS = 30 * 60_000;
const RATE_LIMIT_WAIT_MS = 60_000;

export class ServiceLimitError extends Error {
  constructor(
    readonly service: Service,
    readonly waitMs: number,
    detail: string,
    /** What the limited call really cost, when it was a paid one. */
    readonly spendUsd = 0,
  ) {
    super(detail);
    this.name = 'ServiceLimitError';
  }
}

/** A `ServiceLimitError` if the text reports a limit of that service, else undefined. */
export function limitFrom(service: Service, text: string, spendUsd = 0): ServiceLimitError | undefined {
  const detail = text.slice(0, 300);
  if (service === 'claude') {
    const found = classifyProviderLimitError(text);
    if (!found.isProviderLimit) return undefined;
    const fallback = found.kind === 'usage_cap' ? USAGE_CAP_WAIT_MS : RATE_LIMIT_WAIT_MS;
    return new ServiceLimitError(service, found.suggestedWaitMs ?? fallback, detail, spendUsd);
  }
  if (service === 'github') {
    const found = classifyGitHubRateLimitError(text);
    return found.isRateLimited ? new ServiceLimitError(service, found.suggestedWaitMs, detail, spendUsd) : undefined;
  }
  return /\b429\b|too many requests|rate[\s_-]?limit/i.test(text)
    ? new ServiceLimitError(service, RATE_LIMIT_WAIT_MS, detail, spendUsd)
    : undefined;
}

/** Runs a call to one service, turning its limit errors into `ServiceLimitError`. */
export function limitedSync<T>(service: Service, call: () => T): T {
  try {
    return call();
  } catch (error) {
    throw asLimit(service, error);
  }
}

export async function limited<T>(service: Service, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw asLimit(service, error);
  }
}

function asLimit(service: Service, error: unknown): unknown {
  if (error instanceof ServiceLimitError) return error;
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text = `${error instanceof Error ? error.message : String(error)}\n${stderr ? String(stderr) : ''}`;
  return limitFrom(service, text) ?? error;
}

export interface Pause {
  readonly service: Service;
  readonly since: number;
  readonly notBefore: number;
  readonly reason: string;
}

export class PauseStore {
  /** `pauses.json` holds the live "not before" times; `pauses.jsonl` every pause there was. */
  constructor(readonly stateDir: string) {}

  private get file(): string {
    return path.join(this.stateDir, 'pauses.json');
  }

  private current(): Partial<Record<Service, Pause>> {
    if (!fs.existsSync(this.file)) return {};
    return JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<Record<Service, Pause>>;
  }

  pause(error: ServiceLimitError, now: number): Pause {
    const pause: Pause = { service: error.service, since: now, notBefore: now + error.waitMs, reason: error.message };
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ ...this.current(), [error.service]: pause }));
    fs.renameSync(`${this.file}.tmp`, this.file);
    appendLine(path.join(this.stateDir, 'pauses.jsonl'), JSON.stringify(pause));
    return pause;
  }

  blocked(services: readonly Service[], now: number): boolean {
    const current = this.current();
    return services.some((service) => (current[service]?.notBefore ?? 0) > now);
  }

  history(): Pause[] {
    const file = path.join(this.stateDir, 'pauses.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').flatMap((line) => {
      try {
        return line.trim() ? [JSON.parse(line) as Pause] : [];
      } catch {
        return []; // torn by a kill
      }
    });
  }
}
