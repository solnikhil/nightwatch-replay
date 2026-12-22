/**
 * One-controller lease. An expired lease, or one whose local PID is dead, can be taken over immediately;
 * remote and older leases last until they expire. File changes are serialized by a process-scoped SQLite write lock.
 * Omega's `claimWaitingWorkflowRun` is not used: it only claims a *waiting workflow run* (see docs/omega-crew-plan.md 0a).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isProcessAlive } from '../win-process-tree.js';

export const DEFAULT_LEASE_MS = 3 * 60_000;

export class LeaseHeldError extends Error {
  constructor(
    readonly owner: string,
    readonly expiresAt: string,
  ) {
    super(`another crew controller holds the lease (owner ${owner}, expires ${expiresAt}); this one will not start`);
    this.name = 'LeaseHeldError';
  }
}

interface LeaseFile {
  readonly owner: string;
  readonly token: string;
  readonly expiresAtMs: number;
  readonly renewedAt: string;
  readonly pid?: number;
  readonly host?: string;
}

function readLease(file: string): LeaseFile | undefined {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as LeaseFile;
    return typeof data.token === 'string' && Number.isFinite(data.expiresAtMs) ? data : undefined;
  } catch {
    return undefined; // missing, torn or corrupt: treated as no live lease
  }
}

const HOST = os.hostname();

function liveHolder(current: LeaseFile, now: number): boolean {
  const { host, pid } = current;
  // Expiry first: a crashed controller's PID can be recycled after a reboot, and an expired owner stops itself.
  if (current.expiresAtMs <= now) return false;
  if (host === HOST && typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) {
    return pid === process.pid || isProcessAlive(pid);
  }
  return true;
}

/** Serializes check-and-rename across processes without leaving a held lock when one is killed. */
function locked<T>(file: string, work: () => T): T {
  const db = new DatabaseSync(`${file}.lock.sqlite`);
  try {
    db.exec('PRAGMA busy_timeout = 2000; BEGIN IMMEDIATE');
    return work();
  } finally {
    db.close();
  }
}

export class RunLease {
  private constructor(
    readonly file: string,
    readonly owner: string,
    readonly token: string,
    private readonly leaseMs: number,
    private readonly now: () => number,
  ) {}

  /** The owner of a live lease in `file`, by the same rule `acquire` uses. Reads only. */
  static liveOwner(file: string, now: number = Date.now()): { owner: string; pid?: number } | undefined {
    const current = readLease(file);
    return current && liveHolder(current, now) ? { owner: current.owner, pid: current.pid } : undefined;
  }

  /** Takes the lease or throws LeaseHeldError when a live one exists. */
  static acquire(
    file: string,
    owner: string,
    leaseMs: number = DEFAULT_LEASE_MS,
    now: () => number = Date.now,
  ): RunLease {
    file = path.resolve(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const token = crypto.randomBytes(8).toString('hex');
    const lease = new RunLease(file, owner, token, leaseMs, now);
    return locked(file, () => {
      const current = readLease(file);
      if (current && liveHolder(current, now())) {
        throw new LeaseHeldError(current.owner, new Date(current.expiresAtMs).toISOString());
      }
      if (fs.existsSync(file)) fs.renameSync(file, `${file}.${token}.dead`);
      lease.write();
      return lease;
    });
  }

  verify(stateDir: string): void {
    if (this.file !== path.resolve(stateDir, 'controller.lease') || !this.held()) {
      throw new Error('the crew controller no longer holds the lease for this state directory');
    }
  }

  private body(): string {
    return JSON.stringify({
      owner: this.owner,
      token: this.token,
      pid: process.pid,
      host: HOST,
      expiresAtMs: this.now() + this.leaseMs,
      renewedAt: new Date(this.now()).toISOString(),
    } satisfies LeaseFile);
  }

  /** True while the file still carries our token and has not expired. */
  held(): boolean {
    const current = readLease(this.file);
    return current?.token === this.token && current.expiresAtMs > this.now();
  }

  private write(): void {
    const tmp = `${this.file}.${this.token}.tmp`;
    fs.writeFileSync(tmp, this.body(), { flush: true });
    fs.renameSync(tmp, this.file);
  }

  /** Extends the lease. Returns false when it was lost (taken over or removed); the caller must stop. */
  renew(): boolean {
    return locked(this.file, () => {
      if (!this.held()) return false;
      this.write();
      return true;
    });
  }

  /** Drops the lease if we still hold it. */
  release(): void {
    locked(this.file, () => {
      if (readLease(this.file)?.token === this.token) fs.rmSync(this.file, { force: true });
    });
  }
}
