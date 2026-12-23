/**
 * Run log: one readable line per event in `<dir>/<runId>.log`, and the same events as JSON lines in
 * `<dir>/<runId>.jsonl` for the Reporter. A heartbeat line every five minutes shows a long run is alive.
 * Appends only; a line that was written is never rewritten.
 */
import fs from 'node:fs';
import path from 'node:path';
import { appendLine } from './append.js';
import { redactSecrets } from '../isolation.js';

export const HEARTBEAT_INTERVAL_MS = 5 * 60_000;

export interface RunLogEvent {
  readonly at: string;
  readonly role: string;
  readonly jobId: string;
  readonly event: string;
  readonly detail: string;
}

/** ISO-8601 local time with the numeric timezone offset, e.g. 2026-12-22T03:04:05.123+05:30. */
export function isoWithOffset(date: Date): string {
  const pad = (n: number, w = 2) => String(Math.abs(n)).padStart(w, '0');
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.trunc(offsetMin / 60))}:${pad(offsetMin % 60)}`
  );
}

const oneLine = (text: string, max = 400): string => text.replace(/\s+/g, ' ').trim().slice(0, max);

export class RunLog {
  readonly logPath: string;
  readonly jsonlPath: string;
  private lastActivityMs: number;

  constructor(
    readonly dir: string,
    readonly runId: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!/^[\w.-]+$/.test(runId)) throw new Error(`unsafe run id ${JSON.stringify(runId)}`);
    fs.mkdirSync(dir, { recursive: true });
    this.logPath = path.join(dir, `${runId}.log`);
    this.jsonlPath = path.join(dir, `${runId}.jsonl`);
    this.lastActivityMs = this.now().getTime();
  }

  /** Appends one event. Secrets are redacted and the detail is cut to one line. */
  write(role: string, jobId: string, event: string, detail = ''): RunLogEvent {
    const when = this.now();
    this.lastActivityMs = when.getTime();
    const entry: RunLogEvent = {
      at: isoWithOffset(when),
      role,
      jobId: jobId || '-',
      event,
      detail: oneLine(redactSecrets(detail)),
    };
    const line = `${entry.at} ${entry.role.padEnd(9)} ${entry.jobId.padEnd(14)} ${entry.event}${entry.detail ? ` ${entry.detail}` : ''}\n`;
    appendLine(this.logPath, line.slice(0, -1));
    appendLine(this.jsonlPath, JSON.stringify(entry));
    return entry;
  }

  async measure<T>(role: string, jobId: string, detail: string, work: (report: (result: string) => void) => Promise<T>): Promise<T> {
    const start = this.now().getTime();
    let summary = 'completed';
    this.write(role, jobId, 'step_start', detail);
    try {
      return await work((result) => { summary = result; });
    } catch (error) {
      summary = `failed: ${error instanceof Error ? error.message : String(error)}`;
      throw error;
    } finally {
      this.write(role, jobId, 'step_end', `${detail} (${Math.max(0, this.now().getTime() - start)} ms): ${summary}`);
    }
  }

  /** Writes a heartbeat line when five minutes passed since the last line. Returns true if it wrote one. */
  heartbeatIfDue(detail = ''): boolean {
    if (this.now().getTime() - this.lastActivityMs < HEARTBEAT_INTERVAL_MS) return false;
    this.write('controller', '-', 'heartbeat', detail);
    return true;
  }
}

/** Reads the machine log back; lines that do not parse (a torn last line after a kill) are skipped and counted. */
export function readRunLogEvents(jsonlPath: string): { events: RunLogEvent[]; skipped: number } {
  if (!fs.existsSync(jsonlPath)) return { events: [], skipped: 0 };
  const events: RunLogEvent[] = [];
  let skipped = 0;
  for (const line of fs.readFileSync(jsonlPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as RunLogEvent);
    } catch {
      skipped += 1;
    }
  }
  return { events, skipped };
}
