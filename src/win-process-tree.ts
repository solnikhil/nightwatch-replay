import { type ChildProcess, type ExecFileException, execFile } from 'node:child_process';
import { resolveExecutable } from './executable-resolver.js';
import { readPidRecord, writePidRecord } from './scoped-tirion.js';

export interface ProcessTreeRegistryHooks {
  readonly onRegister?: (pid: number) => void;
  readonly onUnregister?: (pid: number) => void;
}

let pidStateDir: string | undefined;

/** From here on, every registry also records its children in `<stateDir>/active-tirion-pids.json`. */
export function recordSpawnedPids(stateDir: string | undefined): void {
  pidStateDir = stateDir;
  if (stateDir) updateRecord(process.pid, 'controllers', true);
}

function updateRecord(pid: number, list: 'controllers' | 'pids', add: boolean): void {
  if (!pidStateDir) return;
  const record = readPidRecord(pidStateDir);
  const rest = record[list].filter((p) => p !== pid);
  writePidRecord(pidStateDir, { ...record, [list]: add ? [...rest, pid] : rest });
}

/**
 * Registry to track and manage active child processes by PID.
 * Enables centralized termination of process trees.
 */
export class ProcessTreeRegistry {
  private readonly processes: Map<number, ChildProcess> = new Map();
  private readonly hooks: ProcessTreeRegistryHooks;
  private abortReason?: string;

  constructor(hooks: ProcessTreeRegistryHooks = {}) {
    this.hooks = hooks;
  }

  /**
   * Register a child process in the registry.
   * @param child - The ChildProcess instance to register
   */
  register(child: ChildProcess): void {
    const pid = child.pid;
    if (pid !== undefined) {
      if (this.abortReason) {
        void terminateProcessTree(pid, { reason: this.abortReason }).catch(() => {});
        return;
      }
      this.processes.set(pid, child);
      updateRecord(pid, 'pids', true);
      this.hooks.onRegister?.(pid);
      child.once('exit', () => {
        updateRecord(pid, 'pids', false);
        if (this.processes.delete(pid)) {
          this.hooks.onUnregister?.(pid);
        }
      });
    }
  }

  /**
   * Unregister a child process by PID.
   * @param pid - The process ID to remove from the registry
   */
  unregister(pid: number): void {
    if (this.processes.delete(pid)) {
      this.hooks.onUnregister?.(pid);
    }
  }

  /**
   * Get all currently active PIDs in the registry.
   * @returns Array of active process IDs
   */
  activePids(): number[] {
    return Array.from(this.processes.keys());
  }

  /** Permanently closes this work unit to new children and terminates the existing trees. */
  abort(reason: string): Promise<void> {
    this.abortReason = reason;
    return this.terminateAll(reason);
  }

  throwIfAborted(): void {
    if (this.abortReason) throw new Error(this.abortReason);
  }

  /**
   * Terminate all registered processes.
   * @param reason - Optional reason for termination (for logging/debugging)
   */
  async terminateAll(reason?: string): Promise<void> {
    const pids = Array.from(this.processes.keys());
    for (const pid of pids) {
      try {
        await terminateProcessTree(pid, { reason });
      } catch {
        // Ignore errors during cleanup
      }
    }
    this.processes.clear();
  }
}

/**
 * Result of a process termination attempt.
 */
export interface TerminateProcessResult {
  pid: number;
  terminated: boolean;
  method: 'taskkill' | 'sigkill' | 'already-exited';
  detail: string;
}

/**
 * Options for process tree termination.
 */
export interface TerminateProcessOptions {
  /**
   * Grace period in milliseconds before escalating to SIGKILL on Unix.
   * @default 1000
   */
  graceMs?: number;

  /**
   * Reason for termination (for logging).
   */
  reason?: string;
}

/**
 * Terminate a process and its entire process tree.
 *
 * On Windows, uses taskkill with /T (tree) and /F (force) flags.
 * On Unix-like systems, attempts SIGTERM first, then SIGKILL after grace period.
 *
 * @param pid - Process ID to terminate
 * @param options - Termination options
 * @returns Promise resolving to termination result
 */
export async function terminateProcessTree(
  pid: number,
  options?: TerminateProcessOptions
): Promise<TerminateProcessResult> {
  const graceMs = options?.graceMs ?? 1000;
  const reason = options?.reason ?? 'unknown';

  if (process.platform === 'win32') {
    return terminateProcessTreeWindows(pid, reason);
  } else {
    return terminateProcessTreeUnix(pid, graceMs, reason);
  }
}

/** Classify a taskkill result; undefined means the caller should try SIGKILL. */
export function classifyTaskkillResult(
  pid: number,
  reason: string,
  error: ExecFileException | null,
  stdout: string,
  stderr: string,
  targetAlive: boolean,
): TerminateProcessResult | undefined {
  const targetPrefix = `SUCCESS: The process with PID ${pid} `;
  // A success for a child can mention the target as its parent. Match the subject PID.
  if (error === null || stdout.split('\n').some((line) => {
    const text = line.trim();
    return text.startsWith(targetPrefix) && text.endsWith(' has been terminated.');
  })) {
    return {
      pid,
      terminated: true,
      method: 'taskkill',
      detail: `Successfully terminated process tree (reason: ${reason})`
    };
  }

  // A missing process in the output might be a child, not the target.
  if (!targetAlive && (
    error.code === 128 || error.message.toLowerCase().includes('not found') || stderr.toLowerCase().includes('not found')
  )) {
    return {
      pid,
      terminated: true,
      method: 'already-exited',
      detail: 'Process was not found or already terminated'
    };
  }

  return undefined;
}

/**
 * Windows-specific process tree termination using taskkill.
 */
async function terminateProcessTreeWindows(
  pid: number,
  reason: string
): Promise<TerminateProcessResult> {
  // Check if the process has already exited
  if (!isProcessAlive(pid)) {
    return {
      pid,
      terminated: true,
      method: 'already-exited',
      detail: 'Process was already terminated'
    };
  }

  return new Promise((resolve) => {
    execFile(
      resolveExecutable('taskkill'),
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: 10000 },
      (error, stdout, stderr) => {
        const classified = classifyTaskkillResult(pid, reason, error, stdout, stderr, error !== null && isProcessAlive(pid));
        if (classified) {
          resolve(classified);
          return;
        }

        // Fallback to SIGKILL if taskkill fails
        try {
          process.kill(pid, 'SIGKILL');
          resolve({
            pid,
            terminated: true,
            method: 'sigkill',
            detail: `Fallback SIGKILL used (taskkill failed: ${error?.message})`
          });
        } catch (killError) {
          const killErrMsg = killError instanceof Error ? killError.message : String(killError);
          resolve({
            pid,
            terminated: false,
            method: 'sigkill',
            detail: `Failed to terminate process: ${killErrMsg}`
          });
        }
      }
    );
  });
}

/**
 * Unix-specific process tree termination using signals.
 */
async function terminateProcessTreeUnix(
  pid: number,
  graceMs: number,
  reason: string
): Promise<TerminateProcessResult> {
  if (!isProcessAlive(pid)) {
    return {
      pid,
      terminated: true,
      method: 'already-exited',
      detail: 'Process was already terminated'
    };
  }

  // Try SIGTERM on the entire process group first (-pid)
  try {
    process.kill(-pid, 'SIGTERM');
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    // If process group doesn't exist, try the single process
    if (errMsg.includes('ESRCH')) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Process already dead
        return {
          pid,
          terminated: true,
          method: 'already-exited',
          detail: 'Process was not found'
        };
      }
    }
  }

  // Wait for grace period
  await new Promise((resolve) => setTimeout(resolve, graceMs));

  // Check if process is still alive
  if (!isProcessAlive(pid)) {
    return {
      pid,
      terminated: true,
      method: 'sigkill',
      detail: `Process terminated gracefully within ${graceMs}ms (reason: ${reason})`
    };
  }

  // Escalate to SIGKILL on process group first, falling back to single pid
  try {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      process.kill(pid, 'SIGKILL');
    }
    return {
      pid,
      terminated: true,
      method: 'sigkill',
      detail: `Sent SIGKILL after grace period of ${graceMs}ms (reason: ${reason})`
    };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    return {
      pid,
      terminated: false,
      method: 'sigkill',
      detail: `Failed to send SIGKILL: ${errMsg}`
    };
  }
}

/**
 * Check if a process is currently alive.
 *
 * Uses process.kill with signal 0 (no actual signal sent) to test process existence.
 * EPERM errors indicate the process exists but cannot be signaled (alive).
 * ESRCH errors indicate the process does not exist (dead).
 *
 * @param pid - Process ID to check
 * @returns true if process is alive, false otherwise
 */
export function isProcessAlive(pid: number): boolean {
  try {
    // Signal 0 doesn't actually send a signal, just checks process existence
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    // EPERM means process exists but we don't have permission
    if (err.code === 'EPERM') {
      return true;
    }
    // ESRCH means process doesn't exist
    if (err.code === 'ESRCH') {
      return false;
    }
    // For any other error, assume alive to be safe
    return true;
  }
}

/**
 * Install global shutdown cleanup hooks for a process registry.
 *
 * Hooks SIGINT and SIGTERM signals to gracefully terminate all registered processes
 * before the application exits. Can only be installed once; subsequent calls are ignored.
 *
 * @param registry - The ProcessTreeRegistry to clean up
 * @returns A function that uninstalls the cleanup hooks
 */
export function installShutdownCleanup(registry: ProcessTreeRegistry): () => void {
  let installed = true;

  const cleanup = async (signal: NodeJS.Signals) => {
    uninstall();
    await registry.terminateAll(`${signal} received`);
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };

  const sigintHandler = () => {
    void cleanup('SIGINT');
  };

  const sigTermHandler = () => {
    void cleanup('SIGTERM');
  };

  const uninstall = () => {
    if (!installed) return;
    installed = false;
    process.removeListener('SIGINT', sigintHandler);
    process.removeListener('SIGTERM', sigTermHandler);
  };

  process.on('SIGINT', sigintHandler);
  process.on('SIGTERM', sigTermHandler);

  return uninstall;
}
