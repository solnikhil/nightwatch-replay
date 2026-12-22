/** Which live Tirion processes belong to the run in a state directory, so other sessions are never counted. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const TIRION_PIDS_FILE = 'active-tirion-pids.json';

interface PidRecord {
  /** Every controller that ran on this state directory. */
  readonly controllers: number[];
  /** Children registered by those controllers that have not been seen to exit. */
  readonly pids: number[];
}

export function readPidRecord(stateDir: string): PidRecord {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, TIRION_PIDS_FILE), 'utf8')) as Partial<PidRecord>;
    return { controllers: raw.controllers ?? [], pids: raw.pids ?? [] };
  } catch {
    return { controllers: [], pids: [] };
  }
}

export function writePidRecord(stateDir: string, record: PidRecord): void {
  const file = path.join(stateDir, TIRION_PIDS_FILE);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(record));
  fs.renameSync(`${file}.tmp`, file);
}

/** child PID -> parent PID for every process. Windows keeps the link after the parent dies. */
export function readParentLinks(): Map<number, number> {
  const links = new Map<number, number>();
  const [file, args] =
    process.platform === 'win32'
      ? [
          path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
          ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'],
        ]
      : ['/bin/ps', ['-A', '-o', 'pid=,ppid=']];
  try {
    const out = execFileSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
    for (const line of out.split(/\r?\n/)) {
      const [pidToken, parentToken] = line.trim().split(/\s+/, 2);
      if (!pidToken || !parentToken || !/^\d+$/.test(pidToken) || !/^\d+$/.test(parentToken)) continue;
      const pid = Number(pidToken);
      const parent = Number(parentToken);
      if (Number.isSafeInteger(pid) && Number.isSafeInteger(parent)) links.set(pid, parent);
    }
  } catch {
    // Without links only directly recorded PIDs can be attributed.
  }
  return links;
}

/** The members of `livePids` that this run started, directly or as descendants of one of its controllers. */
export function scopedTirionPids(
  stateDir: string,
  livePids: readonly number[],
  extraRoots: readonly (number | null | undefined)[] = [],
  parentLinks: () => Map<number, number> = readParentLinks,
): number[] {
  const record = readPidRecord(stateDir);
  const ours = new Set([...record.controllers, ...record.pids, ...extraRoots.filter((p): p is number => !!p)]);
  if (livePids.length === 0 || ours.size === 0) return [];
  let links: Map<number, number> | undefined;
  return livePids.filter((pid) => {
    if (ours.has(pid)) return true;
    links ??= parentLinks();
    const seen = new Set<number>();
    for (let at = links.get(pid); at !== undefined && !seen.has(at); at = links.get(at)) {
      if (ours.has(at)) return true;
      seen.add(at);
    }
    return false;
  });
}
