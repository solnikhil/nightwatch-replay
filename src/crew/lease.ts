/**
 * One-controller lease. A lease file is created exclusively; the holder renews it on a heartbeat; a lease whose
 * expiry passed (the holder was killed) is taken over by moving the dead file aside, so of two takers only one wins.
 * Omega's `claimWaitingWorkflowRun` is not used: it only claims a *waiting workflow run* (see docs/omega-crew-plan.md 0a).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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
}

function readLease(file: string): LeaseFile | undefined {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as LeaseFile;
    return typeof data.token === 'string' && Number.isFinite(data.expiresAtMs) ? data : undefined;
  } catch {
    return undefined; // missing, torn or corrupt: treated as no live lease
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

  /** Takes the lease or throws LeaseHeldError when a live one exists. */
  static acquire(
    file: string,
    owner: string,
    leaseMs: number = DEFAULT_LEASE_MS,
    now: () => number = Date.now,
  ): RunLease {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const token = crypto.randomBytes(8).toString('hex');
    const lease = new RunLease(file, owner, token, leaseMs, now);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const fd = fs.openSync(file, 'wx');
        fs.writeSync(fd, lease.body());
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        return lease;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const current = readLease(file);
      if (current && current.expiresAtMs > now()) {
        throw new LeaseHeldError(current.owner, new Date(current.expiresAtMs).toISOString());
      }
      try {
        fs.renameSync(file, `${file}.${token}.dead`); // only one taker can move the same file
      } catch {
        // someone else moved it first; loop and see who holds the new one
      }
    }
    const holder = readLease(file);
    throw new LeaseHeldError(holder?.owner ?? 'unknown', new Date(holder?.expiresAtMs ?? 0).toISOString());
  }

  private body(): string {
    return JSON.stringify({
      owner: this.owner,
      token: this.token,
      expiresAtMs: this.now() + this.leaseMs,
      renewedAt: new Date(this.now()).toISOString(),
    } satisfies LeaseFile);
  }

  /** True while the file still carries our token and has not expired. */
  held(): boolean {
    const current = readLease(this.file);
    return current?.token === this.token && current.expiresAtMs > this.now();
  }

  /** Extends the lease. Returns false when it was lost (taken over or removed); the caller must stop. */
  renew(): boolean {
    if (!this.held()) return false;
    const tmp = `${this.file}.${this.token}.tmp`;
    fs.writeFileSync(tmp, this.body());
    fs.renameSync(tmp, this.file);
    return true;
  }

  /** Drops the lease if we still hold it. */
  release(): void {
    if (readLease(this.file)?.token === this.token) {
      try {
        fs.rmSync(this.file, { force: true });
      } catch {
        // an expired lease is harmless; the next controller takes it over
      }
    }
  }
}
