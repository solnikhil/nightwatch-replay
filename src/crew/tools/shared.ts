/** What the real crew tools share: settings, small state files, the ledger and abortable child processes. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveExecutable } from '../../executable-resolver.js';
import { NightwatchLedgerStore } from '../../ledger-store.js';
import type { AnalysisResult, FrozenEvidenceBundle, PublishTargetMode, WorkLane as ShiftLane } from '../../types.js';
import { ProcessTreeRegistry } from '../../win-process-tree.js';
import type { JobRecord } from '../roles/role.js';

export type RepairDriver = 'tirion' | 'deterministic_test_patch';

export interface CrewToolsConfig {
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly deadlineMs?: number;
  readonly publishMode?: PublishTargetMode;
  readonly githubPublishRepo?: string;
  readonly githubBaseBranch?: string;
  readonly repairDriver: RepairDriver;
  readonly tirionProviderProfile: string;
  readonly tirionModel: string;
  readonly maxModelRequests: number;
  readonly attemptTimeoutSec: number;
  readonly sonarHostUrl?: string;
  readonly sonarProjectKey?: string;
  readonly sonarBranch?: string;
  readonly sonarToken?: string;
  readonly scoutRankingPath?: string;
  readonly preferredSonarRule?: string;
  readonly preferredTargetFile?: string;
  readonly lanes: readonly ShiftLane[];
  readonly flakySuites?: readonly string[];
  readonly flakyRuns?: number;
  readonly flakyCandidateRuns?: number;
  readonly fetchImpl?: typeof fetch;
}

/** Local mode is anything that may not write to GitHub. */
export const publishesToGitHub = (config: Pick<CrewToolsConfig, 'publishMode' | 'githubPublishRepo'>): boolean =>
  config.publishMode !== 'local' && Boolean(config.githubPublishRepo);

/** Frozen before any repair worker starts; the Verifier reads this, never the Fixer's messages. */
export interface Prepared {
  readonly analysis: AnalysisResult;
  readonly evidence: FrozenEvidenceBundle;
  readonly diagnosisOnly: boolean;
  readonly paidAuthoringDeferred?: boolean;
}

export const attemptRunId = (jobId: string, attempt: number): string => `${jobId}-a${attempt}`;
export const publishBranch = (jobId: string): string => `nightwatch/${jobId}`;

export function analysisOf(job: JobRecord): AnalysisResult {
  const analysis = job.finding.data?.['analysis'] as AnalysisResult | undefined;
  if (!analysis?.selectedFinding) throw new Error(`job for ${job.finding.findingId} carries no analysis`);
  return analysis;
}

/** Bound the legacy synchronous publishing CLI so it cannot hide the deadline from the controller. */
export function crewNetworkRunner(executable: 'git' | 'gh', deadlineMs?: number): (args: string[], cwd: string) => string {
  return (args, cwd) => {
    const remaining = deadlineMs === undefined ? 2 ** 31 - 1 : deadlineMs - Date.now();
    if (remaining <= 0) throw new Error('crew deadline reached before starting a network command');
    return execFileSync(resolveExecutable(executable), args, { cwd, encoding: 'utf8', windowsHide: true,
      maxBuffer: 16 * 1024 * 1024, timeout: Math.min(2 ** 31 - 1, remaining), killSignal: 'SIGKILL' });
  };
}

export function git(args: readonly string[], cwd?: string): string {
  const long = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
  return execFileSync(resolveExecutable('git'), [...long, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export class ToolState {
  private store: NightwatchLedgerStore | undefined;
  readonly stateDir: string;

  constructor(stateDir: string) {
    this.stateDir = path.resolve(stateDir);
  }

  get mirrorDir(): string {
    return path.join(this.stateDir, 'mirror.git');
  }

  get ledger(): NightwatchLedgerStore {
    fs.mkdirSync(this.stateDir, { recursive: true });
    this.store ??= new NightwatchLedgerStore(path.join(this.stateDir, 'nightwatch-ledger.sqlite'));
    return this.store;
  }

  close(): void {
    this.store?.close();
    this.store = undefined;
  }

  private file(kind: string, name: string): string {
    return path.join(this.stateDir, 'crew-tools', kind, `${name}.json`);
  }

  read<T>(kind: string, name: string): T | undefined {
    const file = this.file(kind, name);
    return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : undefined;
  }

  write(kind: string, name: string, value: unknown): void {
    const file = this.file(kind, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(value));
    fs.renameSync(`${file}.tmp`, file);
  }
}

/** Runs `work` with its own process registry; a stop kills everything the work started. */
export async function abortable<T>(signal: AbortSignal, work: (registry: ProcessTreeRegistry) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const registry = new ProcessTreeRegistry();
  let cleanup: Promise<void> | undefined;
  const stop = () => { cleanup = registry.abort('crew-abort'); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await work(registry);
  } finally {
    signal.removeEventListener('abort', stop);
    await cleanup;
  }
}
