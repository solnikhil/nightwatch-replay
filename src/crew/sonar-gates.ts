import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SonarGateResult } from '../types.js';

export interface SonarGateRecord {
  readonly pr: number;
  readonly commit: string;
  readonly sequence: number;
  readonly result: SonarGateResult;
}

/** One immutable receipt per evaluation. Sequence, not the wall clock, determines the latest result. */
export class SonarGateStore {
  constructor(private readonly stateDir: string) {}

  private directory(pr: number, commit: string): string {
    // Encoding preserves exact key equality, including on case-insensitive filesystems.
    return path.join(this.stateDir, 'sonar-gates', String(pr), Buffer.from(commit).toString('hex'));
  }

  append(pr: number, commit: string, result: SonarGateResult): SonarGateRecord {
    const dir = this.directory(pr, commit);
    fs.mkdirSync(dir, { recursive: true });
    const sequence = (sequences(dir).at(-1) ?? 0) + 1;
    const record = { pr, commit, sequence, result };
    const temp = path.join(dir, `${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temp, JSON.stringify(record), { flag: 'wx' });
      // Publish the whole receipt atomically, without ever replacing an existing receipt.
      fs.linkSync(temp, path.join(dir, `${sequence}.json`));
    } finally {
      fs.rmSync(temp, { force: true });
    }
    return record;
  }

  history(pr: number, commit: string): SonarGateRecord[] {
    const dir = this.directory(pr, commit);
    return sequences(dir).map((sequence) => readRecord(dir, pr, commit, sequence));
  }

  historyForPr(pr: number): SonarGateRecord[] {
    const root = path.join(this.stateDir, 'sonar-gates', String(pr));
    if (!fs.existsSync(root)) return [];
    const groups = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.length % 2 === 0 && /^[0-9a-f]+$/.test(entry.name))
      .map((entry) => this.history(pr, Buffer.from(entry.name, 'hex').toString()))
      .filter((rows) => rows.length > 0);
    return groups.sort((a, b) => a[0]!.result.checkedAt.localeCompare(b[0]!.result.checkedAt)).flat();
  }

  latest(pr: number, commit: string): SonarGateRecord | undefined {
    const dir = this.directory(pr, commit);
    const sequence = sequences(dir).at(-1);
    return sequence === undefined ? undefined : readRecord(dir, pr, commit, sequence);
  }
}

function sequences(dir: string): number[] {
  try {
    return fs.readdirSync(dir).filter((file) => /^\d+\.json$/.test(file))
      .map((file) => Number.parseInt(file, 10)).sort((a, b) => a - b);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function readRecord(dir: string, pr: number, commit: string, sequence: number): SonarGateRecord {
  const record = JSON.parse(fs.readFileSync(path.join(dir, `${sequence}.json`), 'utf8')) as SonarGateRecord;
  if (record.pr !== pr || record.commit !== commit || record.sequence !== sequence) {
    throw new Error(`invalid SonarQube receipt for PR #${pr} at ${commit} (evaluation ${sequence})`);
  }
  return record;
}
