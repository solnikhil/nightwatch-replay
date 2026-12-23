import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from './isolation.js';
import { writeAtomic } from './crew/atomic.js';

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Secret patterns first, then absolute home paths (this machine's and any other user's). */
export function redactForExport(text: string): string {
  let out = redactSecrets(text);
  const homes = new Set<string>([os.homedir(), process.env.USERPROFILE ?? '', process.env.HOME ?? ''].filter(Boolean));
  for (const home of homes) {
    for (const variant of new Set([home, home.replaceAll('\\', '/'), home.replaceAll('\\', '\\\\')])) {
      out = out.replace(new RegExp(escapeRegExp(variant), 'gi'), '~');
    }
  }
  out = out
    .replace(/[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[^\\/\s"'`<>|:*?]+/gi, '~')
    .replace(/\/(?:Users|home)\/[^/\s"'`<>|:*?]+/g, '~')
    .replace(/~(?:\\\\|\\|\/)\.t3(?:\\\\|\\|\/)scratch(?:\\\\|\\|\/)[^\\/\s"'`<>|:*?]+/gi, '<workspace>');
  return out;
}

function readableLogLine(line: string): string {
  try {
    const e = JSON.parse(line) as Record<string, unknown>;
    const { event, at, ts, time, ...rest } = e;
    const stamp = String(at ?? ts ?? time ?? '');
    const kv = Object.entries(rest)
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join(' ');
    return `${stamp ? `${stamp} ` : ''}${String(event ?? 'event')}${kv ? ` ${kv}` : ''}`;
  } catch {
    return line;
  }
}

export interface RunsExportInput {
  readonly runsDir: string;
  readonly shiftLogPath: string;
  readonly summaryMarkdown: string;
  readonly morningReportHtmlPath: string | null;
  readonly morningReportJsonPath: string | null;
  readonly recoveryProofJson?: string | null;
  readonly recoveryProofMarkdown?: string | null;
}

/** Writes the readable run log, a short summary and the Morning Report, all redacted, to `runsDir`. */
export function exportRunsDir(input: RunsExportInput): string[] {
  const dir = path.resolve(input.runsDir);
  fs.mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  const put = (name: string, content: string) => {
    const p = path.join(dir, name);
    writeAtomic(p, redactForExport(content));
    written.push(p);
  };
  const log = fs.existsSync(input.shiftLogPath) ? fs.readFileSync(input.shiftLogPath, 'utf8') : '';
  put(
    'run-log.txt',
    `${log
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0)
      .map(readableLogLine)
      .join('\n')}\n`,
  );
  put('summary.md', input.summaryMarkdown);
  if (input.morningReportHtmlPath && fs.existsSync(input.morningReportHtmlPath)) {
    put('morning-report.html', fs.readFileSync(input.morningReportHtmlPath, 'utf8'));
  }
  if (input.morningReportJsonPath && fs.existsSync(input.morningReportJsonPath)) {
    put('morning-report.json', fs.readFileSync(input.morningReportJsonPath, 'utf8'));
  }
  if (input.recoveryProofJson) {
    put('recovery-proof-report.json', input.recoveryProofJson);
  }
  if (input.recoveryProofMarkdown) {
    put('recovery-proof-report.md', input.recoveryProofMarkdown);
  }
  return written;
}
