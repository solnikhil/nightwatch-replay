import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveExecutable } from './executable-resolver.js';
import { listOpenGitHubPrs, type OpenGitHubPrInfo } from './github-publisher.js';
import { CREW_LEASE_RUN_ID, isCrewCompletion, readCrewSnapshot } from './crew/recovery-snapshot.js';
import { redactSecrets } from './isolation.js';
import { scopedTirionPids } from './scoped-tirion.js';
import { NightwatchLedgerStore } from './ledger-store.js';
import { OmegaCheckpointEngine } from './omega-checkpoints.js';
import { parseWindowsTasklistPids } from './preflight.js';
import type {
  ActiveWorkerLeaseRecord,
  PrCandidateRecord,
  ShiftRunRecord,
  SpendReservation,
} from './types.js';
import { terminateProcessTree } from './win-process-tree.js';

export interface ProcessTreeNode {
  readonly pid: number;
  readonly parentPid: number | null;
  readonly name: string;
}

export interface OmegaRunSnapshotItem {
  readonly omegaRunId: string;
  readonly nightwatchRunId: string;
  readonly status: string;
  readonly lastCompletedStage: string | null;
  readonly checkpointReasons: readonly string[];
  readonly activeCrewFix?: { readonly jobId: string; readonly attempt: number };
}

type ProofReservation = SpendReservation & { readonly crewEnvelope?: true };

export interface RecoverySnapshot {
  readonly capturedAt: string;
  readonly phase: 'pre_kill' | 'post_kill' | 'post_recovery';
  readonly stateDir: string;
  readonly controllerPid: number | null;
  readonly shiftRun: ShiftRunRecord | null;
  readonly omegaRuns: readonly OmegaRunSnapshotItem[];
  readonly spendReservations: readonly ProofReservation[];
  readonly unsettledReservations: readonly ProofReservation[];
  readonly activeWorkerLeases: readonly ActiveWorkerLeaseRecord[];
  readonly ledgerPrCandidates: readonly PrCandidateRecord[];
  readonly openGitHubPrs: readonly OpenGitHubPrInfo[];
  readonly liveProcessTree: readonly ProcessTreeNode[];
  readonly liveTirionPids: readonly number[];
  /** Checks that could not be read. An empty list above then proves nothing. */
  readonly unavailableChecks?: readonly ('github_prs' | 'tirion_processes')[];
}

export interface RecoveryInvariantResult {
  readonly name: string;
  readonly passed: boolean;
  /** Nothing went wrong, but this kill gave the check nothing to test. */
  readonly notTested?: boolean;
  readonly detail: string;
}

export interface RecoveryKillCycleResult {
  readonly cycleIndex: number;
  readonly plannedDelayMs: number;
  readonly actualElapsedMs: number;
  readonly killedPid: number | null;
  readonly killMethod: string;
  readonly recoveryTimedOut?: boolean;
  readonly passed: boolean;
  readonly invariants: readonly RecoveryInvariantResult[];
  readonly preKill: RecoverySnapshot;
  readonly postKill: RecoverySnapshot;
  readonly postRecovery: RecoverySnapshot;
}

export interface RecoveryProofProvenance {
  readonly rebuiltFrom: string;
  readonly originalVerifiedAt: string;
  readonly sourceShiftId: string | null;
  readonly sourceSnapshots: readonly string[];
  readonly budgetLogSummary?: {
    readonly totalEvents: number;
    readonly reserveEvents: number;
    readonly settleEvents: number;
    readonly distinctReservations: number;
    readonly committedUsd: number;
  };
  readonly note: string;
}

export interface RecoveryProofVerification {
  readonly verifiedAt: string;
  readonly passed: boolean;
  readonly mode: 'automated_taskkill' | 'manual_reboot';
  readonly killDelayMs: number | null;
  readonly killedPid: number | null;
  readonly killMethod: string | null;
  readonly recoveryWaitSec?: number;
  readonly recoveryTimedOut?: boolean;
  readonly plannedKills?: number;
  readonly executedKills?: number;
  readonly plannedKillDelaysMs?: readonly number[];
  readonly killWindowMin?: { readonly min: number; readonly max: number } | null;
  readonly cycles?: readonly RecoveryKillCycleResult[];
  readonly invariants: readonly RecoveryInvariantResult[];
  readonly preKill: RecoverySnapshot;
  readonly postKill: RecoverySnapshot | null;
  readonly postRecovery: RecoverySnapshot;
  readonly provenance?: RecoveryProofProvenance;
}

function getSystem32Exe(name: string): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows';
  return path.join(systemRoot, 'System32', name);
}

/**
 * Cryptographically unbiased random kill delay inside [minDelayMs, maxDelayMs].
 */
export function pickRandomKillDelayMs(minDelayMs: number, maxDelayMs: number): number {
  const min = Math.max(0, Math.floor(minDelayMs));
  const max = Math.max(min, Math.floor(maxDelayMs));
  if (min === max) return min;
  return crypto.randomInt(min, max + 1);
}

export function resolveKillWindowOptions(options: {
  readonly minKillDelayMin?: number;
  readonly maxKillDelayMin?: number;
  readonly minKillDelaySec?: number;
  readonly maxKillDelaySec?: number;
  readonly kills?: number;
}): {
  readonly minDelayMs: number;
  readonly maxDelayMs: number;
  readonly unitMode: 'minutes' | 'seconds';
  readonly kills: number;
  readonly killWindowMin: { readonly min: number; readonly max: number } | null;
} {
  const kills = options.kills ?? 1;
  if (!Number.isInteger(kills) || kills < 1 || kills > 10) {
    throw new Error(`Invalid --kills value ${String(options.kills)} (expected integer 1..10).`);
  }

  const hasMinFlags =
    options.minKillDelayMin !== undefined || options.maxKillDelayMin !== undefined;
  const hasSecFlags =
    options.minKillDelaySec !== undefined || options.maxKillDelaySec !== undefined;

  if (hasMinFlags && hasSecFlags) {
    throw new Error(
      'Cannot combine minute kill-delay flags (--min/max-kill-delay-min) with second flags (--min/max-kill-delay-sec).',
    );
  }

  if (hasMinFlags) {
    const minMin = options.minKillDelayMin ?? 30;
    const maxMin = options.maxKillDelayMin ?? Math.max(minMin, 240);
    if (!Number.isFinite(minMin) || !Number.isFinite(maxMin) || minMin <= 0 || maxMin < minMin) {
      throw new Error(
        `Invalid minute kill window [${String(minMin)}, ${String(maxMin)}] (expected 0 < min <= max).`,
      );
    }
    return {
      minDelayMs: Math.round(minMin * 60_000),
      maxDelayMs: Math.round(maxMin * 60_000),
      unitMode: 'minutes',
      kills,
      killWindowMin: { min: minMin, max: maxMin },
    };
  }

  const minSec = options.minKillDelaySec ?? 5;
  const maxSec = options.maxKillDelaySec ?? Math.max(minSec, 20);
  if (!Number.isFinite(minSec) || !Number.isFinite(maxSec) || minSec <= 0 || maxSec < minSec) {
    throw new Error(
      `Invalid second kill window [${String(minSec)}, ${String(maxSec)}] (expected 0 < min <= max).`,
    );
  }
  return {
    minDelayMs: Math.max(1_000, Math.round(minSec * 1_000)),
    maxDelayMs: Math.max(1_000, Math.round(maxSec * 1_000)),
    unitMode: 'seconds',
    kills,
    killWindowMin: null,
  };
}

/**
 * Generates `kills` separate cryptographically random kill times (sorted ascending)
 * across `[minDelayMs, maxDelayMs]` using disjoint stratified sub-windows so multi-kill
 * schedules remain well separated across a long shift.
 */
export function planKillScheduleMs(params: {
  readonly minDelayMs: number;
  readonly maxDelayMs: number;
  readonly kills: number;
}): number[] {
  const min = Math.max(0, Math.floor(params.minDelayMs));
  const max = Math.max(min, Math.floor(params.maxDelayMs));
  const kills = Math.max(1, Math.floor(params.kills));

  if (kills === 1) {
    return [pickRandomKillDelayMs(min, max)];
  }
  if (max === min) {
    return Array.from({ length: kills }, () => min);
  }

  const span = max - min;
  const bucketSize = Math.floor(span / kills);
  const margin = bucketSize >= 20 ? Math.min(Math.floor(bucketSize * 0.1), 5 * 60_000) : 0;
  const delays: number[] = [];

  for (let i = 0; i < kills; i++) {
    const rawLo = min + i * bucketSize;
    const rawHi = i === kills - 1 ? max : min + (i + 1) * bucketSize - 1;
    let lo = i === 0 ? rawLo : Math.min(rawHi, rawLo + Math.floor(margin / 2));
    const hi = i === kills - 1 ? rawHi : Math.max(lo, rawHi - Math.ceil(margin / 2));
    if (i > 0 && lo <= delays[i - 1]! && delays[i - 1]! < hi) {
      lo = delays[i - 1]! + 1;
    }
    delays.push(pickRandomKillDelayMs(lo, hi));
  }
  return delays;
}

/**
 * Lists live Windows descendant processes rooted at `rootPid` using CIM (read-only).
 */
export function inspectLiveProcessTree(rootPid: number | null): ProcessTreeNode[] {
  if (!rootPid || rootPid <= 0 || process.platform !== 'win32') {
    return [];
  }
  try {
    const psExe = path.join(
      process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const script =
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress';
    const raw = execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
    }).trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const all: ProcessTreeNode[] = rows
      .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
      .map((r) => ({
        pid: Number(r.ProcessId),
        parentPid: typeof r.ParentProcessId === 'number' ? r.ParentProcessId : null,
        name: String(r.Name ?? 'unknown'),
      }))
      .filter((n) => Number.isInteger(n.pid) && n.pid > 0);

    const byParent = new Map<number, ProcessTreeNode[]>();
    const byPid = new Map<number, ProcessTreeNode>();
    for (const n of all) {
      byPid.set(n.pid, n);
      if (n.parentPid !== null) {
        const list = byParent.get(n.parentPid) ?? [];
        list.push(n);
        byParent.set(n.parentPid, list);
      }
    }

    const root = byPid.get(rootPid);
    if (!root) return [];
    const visited = new Set<number>([root.pid]);
    const queue: ProcessTreeNode[] = [root];
    const tree: ProcessTreeNode[] = [];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      tree.push(curr);
      for (const child of byParent.get(curr.pid) ?? []) {
        if (!visited.has(child.pid)) {
          visited.add(child.pid);
          queue.push(child);
        }
      }
    }
    return tree;
  } catch {
    return [];
  }
}

export function listLiveTirionPids(): number[] {
  try {
    return probeLiveTirionPids();
  } catch {
    return [];
  }
}

/** Throws when the process list cannot be read, so "none found" is never a guess. */
function probeLiveTirionPids(): number[] {
  if (process.platform === 'win32') {
    const out = execFileSync(
      getSystem32Exe('tasklist.exe'),
      ['/FI', 'IMAGENAME eq tirion.exe', '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
    );
    return parseWindowsTasklistPids(out);
  }
  try {
    const out = execFileSync('/usr/bin/pgrep', ['-x', 'tirion'], {
      encoding: 'utf8',
      timeout: 5_000,
    }).trim();
    return out
      .split(/\r?\n/)
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isInteger(n) && n > 0);
  } catch (error) {
    // pgrep exits 1 when nothing matches.
    if ((error as { status?: unknown }).status === 1) return [];
    throw error;
  }
}

/**
 * Captures a full read-only snapshot of Nightwatch state (Omega runs, spend reservations,
 * worker leases, ledger PRs, optional GitHub open PRs, and live process tree).
 */
export async function captureRecoverySnapshot(params: {
  readonly stateDir: string;
  readonly phase: 'pre_kill' | 'post_kill' | 'post_recovery';
  readonly controllerPid?: number | null;
  readonly githubPublishRepo?: string;
  readonly openPrsLoader?: (repo: string) => OpenGitHubPrInfo[];
  readonly processTreeInspector?: (pid: number | null) => ProcessTreeNode[];
  readonly liveTirionInspector?: () => number[];
}): Promise<RecoverySnapshot> {
  const stateDir = path.resolve(params.stateDir);
  const ledgerPath = path.join(stateDir, 'nightwatch-ledger.sqlite');
  const omegaPath = path.join(stateDir, 'omega-durable-runs.sqlite');

  let shiftRun: ShiftRunRecord | null = null;
  let spendReservations: SpendReservation[] = [];
  let activeWorkerLeases: ActiveWorkerLeaseRecord[] = [];
  let ledgerPrCandidates: PrCandidateRecord[] = [];

  if (fs.existsSync(ledgerPath)) {
    for (let attempt = 0; attempt < 4; attempt++) {
      let ledger: NightwatchLedgerStore | null = null;
      try {
        ledger = new NightwatchLedgerStore(ledgerPath);
        shiftRun = ledger.getLatestShiftRun() ?? null;
        spendReservations = ledger.listAllSpendReservations();
        activeWorkerLeases = ledger.listUnreleasedWorkerLeases();
        ledgerPrCandidates = ledger.listPrCandidates();
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.toLowerCase().includes('locked') || attempt === 3) {
          throw err;
        }
        await sleepMs(150 * (attempt + 1));
      } finally {
        ledger?.close();
      }
    }
  }

  const omegaRuns: OmegaRunSnapshotItem[] = [];
  if (fs.existsSync(omegaPath)) {
    const omega = await OmegaCheckpointEngine.open(stateDir);
    try {
      const records = await omega.listRuns();
      for (const rec of records) {
        const st = omega.extractState(rec);
        omegaRuns.push({
          omegaRunId: rec.id,
          nightwatchRunId: st.nightwatchRunId,
          status: rec.status,
          lastCompletedStage: st.lastCompletedStage,
          checkpointReasons: rec.checkpoints.map((c) => c.reason),
        });
      }
    } finally {
      omega.close();
    }
  }

  const unavailableChecks: ('github_prs' | 'tirion_processes')[] = [];
  let openGitHubPrs: OpenGitHubPrInfo[] = [];
  if (params.githubPublishRepo) {
    try {
      openGitHubPrs = params.openPrsLoader
        ? [...params.openPrsLoader(params.githubPublishRepo)]
        : listOpenGitHubPrs({ repoFullName: params.githubPublishRepo });
    } catch {
      unavailableChecks.push('github_prs');
    }
  }

  const crew = await readCrewSnapshot(stateDir);
  if (crew) {
    shiftRun = crew.shiftRun;
    spendReservations = [...spendReservations, ...crew.spendReservations];
    omegaRuns.push(...crew.work);
    // A published job is in both places; count it once.
    const staged = new Set(ledgerPrCandidates.map((c) => c.branchName));
    ledgerPrCandidates = [...ledgerPrCandidates, ...crew.prCandidates.filter((c) => !staged.has(c.branchName))];
    activeWorkerLeases = [...activeWorkerLeases, ...crew.leases];
  }

  const inspectTree = params.processTreeInspector ?? inspectLiveProcessTree;
  const inspectTirion = params.liveTirionInspector ?? probeLiveTirionPids;
  let tirionPids: readonly number[] = [];
  try {
    tirionPids = inspectTirion();
  } catch {
    unavailableChecks.push('tirion_processes');
  }

  return {
    capturedAt: new Date().toISOString(),
    phase: params.phase,
    stateDir,
    controllerPid: params.controllerPid ?? null,
    shiftRun,
    omegaRuns,
    spendReservations,
    unsettledReservations: spendReservations.filter((r) => r.status === 'reserved'),
    activeWorkerLeases,
    ledgerPrCandidates,
    openGitHubPrs,
    liveProcessTree: inspectTree(params.controllerPid ?? null),
    liveTirionPids: scopedTirionPids(stateDir, [...tirionPids], [params.controllerPid]),
    ...(unavailableChecks.length > 0 ? { unavailableChecks } : {}),
  };
}

function checkNoDuplicatePrs(post: RecoverySnapshot): RecoveryInvariantResult {
  if (post.unavailableChecks?.includes('github_prs')) {
    return { name: 'no_duplicate_prs', passed: false, detail: 'The open GitHub PR list could not be read, so duplicates were not ruled out.' };
  }
  const seenLedgerBranches = new Set<string>();
  const dupLedgerBranches: string[] = [];
  const seenFindingBase = new Set<string>();
  const dupFindingBase: string[] = [];

  for (const pr of post.ledgerPrCandidates) {
    if (seenLedgerBranches.has(pr.branchName)) {
      dupLedgerBranches.push(pr.branchName);
    }
    seenLedgerBranches.add(pr.branchName);
    const fbKey = `${pr.findingId}::${pr.baseCommit}`;
    if (seenFindingBase.has(fbKey)) {
      dupFindingBase.push(fbKey);
    }
    seenFindingBase.add(fbKey);
  }

  const seenGhBranches = new Set<string>();
  const dupGhBranches: string[] = [];
  for (const pr of post.openGitHubPrs) {
    if (seenGhBranches.has(pr.headRefName)) {
      dupGhBranches.push(pr.headRefName);
    }
    seenGhBranches.add(pr.headRefName);
  }

  const passed =
    dupLedgerBranches.length === 0 &&
    dupFindingBase.length === 0 &&
    dupGhBranches.length === 0;

  return {
    name: 'no_duplicate_prs',
    passed,
    detail: passed
      ? `0 duplicate PRs (${post.ledgerPrCandidates.length} unique ledger candidates, ${post.openGitHubPrs.length} open GitHub PRs checked).`
      : `Duplicate PRs detected: ledgerBranches=[${dupLedgerBranches.join(', ')}], findingBase=[${dupFindingBase.join(', ')}], githubBranches=[${dupGhBranches.join(', ')}].`,
  };
}

const CREW_INNER_JOB_RE = /^(job-[0-9a-f]{16})(?:-a\d+|_lane_a_author(?:_\d+)?)?$/;

export function formatCommittedUsd(usd: number): string {
  const fixed6 = Number(usd.toFixed(6));
  if (Math.abs(fixed6 * 10_000 - Math.round(fixed6 * 10_000)) < 1e-6) {
    return fixed6.toFixed(4);
  }
  // Not a multiple of 0.0001, so six decimals end in at most one zero.
  return fixed6.toFixed(6).replace(/0$/, '');
}

export interface RecoveryReservationSummary {
  readonly unique: readonly ProofReservation[];
  readonly postById: ReadonlyMap<string, ProofReservation>;
  readonly conflicts: ReadonlySet<string>;
  readonly distinctReservationCount: number;
  readonly settledCount: number;
  readonly unsettledCount: number;
  readonly coveredInnerCount: number;
  readonly rawRecordCount: number;
  readonly committedUsd: number;
}

export function summarizeRecoveryReservations(
  reservations: readonly ProofReservation[],
): RecoveryReservationSummary {
  const postById = new Map<string, ProofReservation>();
  const conflicts = new Set<string>();
  for (const res of reservations) {
    const first = postById.get(res.reservationId);
    if (first) {
      if (first.runId !== res.runId || first.attemptIndex !== res.attemptIndex || first.status !== res.status ||
          first.reservedUsd !== res.reservedUsd || first.settledUsd !== res.settledUsd || first.createdAt !== res.createdAt) {
        conflicts.add(res.reservationId);
      }
      // If the same row is visible from both sources, preserve its crew provenance.
      if (res.crewEnvelope && !first.crewEnvelope) postById.set(res.reservationId, res);
      continue;
    }
    postById.set(res.reservationId, res);
  }
  const unique = [...postById.values()];
  const envelopeJobs = new Set<string>();
  for (const r of unique) {
    if (r.crewEnvelope) envelopeJobs.add(r.runId);
  }
  let distinctReservationCount = 0;
  let settledCount = 0;
  let unsettledCount = 0;
  let coveredInnerCount = 0;
  for (const r of unique) {
    if (!r.crewEnvelope) {
      const job = CREW_INNER_JOB_RE.exec(r.runId)?.[1];
      if (job && envelopeJobs.has(job)) {
        coveredInnerCount += 1;
        continue;
      }
    }
    distinctReservationCount += 1;
    if (r.status === 'reserved') unsettledCount += 1;
    else if (r.status === 'settled' || r.settledUsd !== null) settledCount += 1;
  }
  return {
    unique,
    postById,
    conflicts,
    distinctReservationCount,
    settledCount,
    unsettledCount,
    coveredInnerCount,
    rawRecordCount: unique.length,
    committedUsd: committedRecoverySpend(unique),
  };
}

function committedRecoverySpend(reservations: readonly ProofReservation[]): number {
  const cost = (r: ProofReservation) => r.status === 'reserved' ? r.reservedUsd : r.settledUsd ?? 0;
  const envelope = new Map<string, number>();
  const detail = new Map<string, number>();
  for (const r of reservations) {
    if (r.crewEnvelope) envelope.set(r.runId, (envelope.get(r.runId) ?? 0) + cost(r));
  }
  let total = 0;
  for (const r of reservations) {
    if (r.crewEnvelope) continue;
    const job = CREW_INNER_JOB_RE.exec(r.runId)?.[1];
    if (job && envelope.has(job)) detail.set(job, (detail.get(job) ?? 0) + cost(r));
    else total += cost(r);
  }
  // One controller reservation covers the inner author/repair ledger rows. Count it once,
  // but never hide an inner overrun or a session that has no enclosing reservation.
  for (const [job, usd] of envelope) total += Math.max(usd, detail.get(job) ?? 0);
  return Number(total.toFixed(6));
}

function checkNoDoubleChargedReservations(
  pre: RecoverySnapshot,
  killed: RecoverySnapshot | null,
  post: RecoverySnapshot,
  previousKills: readonly RecoverySnapshot[],
): RecoveryInvariantResult {
  const summary = summarizeRecoveryReservations(post.spendReservations);
  const { unique, postById, conflicts, committedUsd } = summary;
  const attempts = new Map<string, ProofReservation[]>();
  for (const res of unique) {
    const key = `${res.runId}#${res.attemptIndex}`;
    const rows = attempts.get(key) ?? [];
    rows.push(res);
    attempts.set(key, rows);
  }
  const cap = post.shiftRun?.budgetCapUsd ?? null;
  const withinCap = cap === null || committedUsd <= cap + 1e-6;
  const cuts = [...previousKills, killed ?? pre];
  const dupAttempts = [...attempts].filter(([, rows]) => {
    if (rows.length === 1) return false;
    if (rows.length !== 2 || cap === null || !withinCap || !rows.every((r) => r.crewEnvelope)) return true;
    const [first, retry] = [...rows].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return first!.status !== 'reserved' || !cuts.some((cut) =>
      cut.shiftRun?.shiftId === post.shiftRun?.shiftId &&
      cut.omegaRuns.some((work) => work.activeCrewFix?.jobId === first!.runId && work.activeCrewFix.attempt === first!.attemptIndex) &&
      cut.unsettledReservations.some((r) => r.reservationId === first!.reservationId && r.reservedUsd === first!.reservedUsd) &&
      !cut.spendReservations.some((r) => r.reservationId === retry!.reservationId) &&
      Date.parse(retry!.createdAt) > Date.parse(cut.capturedAt));
  }).map(([key]) => key);

  const missingPreIds: string[] = [];
  for (const preUnsettled of pre.unsettledReservations) {
    if (!postById.has(preUnsettled.reservationId)) {
      missingPreIds.push(preUnsettled.reservationId);
    }
  }

  const preUnsettledSummary = summarizeRecoveryReservations(pre.unsettledReservations);
  const innerNote = summary.coveredInnerCount > 0
    ? `; ${summary.coveredInnerCount} inner ledger settlements matched to crew envelopes`
    : '';
  const passed = conflicts.size === 0 && dupAttempts.length === 0 && missingPreIds.length === 0 && withinCap;
  return {
    name: 'no_double_charged_reservations',
    passed,
    detail: passed
      ? `${summary.distinctReservationCount} distinct spend reservations (${summary.settledCount} settled${innerNote}); ${preUnsettledSummary.distinctReservationCount} pre-kill unsettled reservation(s) preserved; committed $${formatCommittedUsd(committedUsd)}${cap === null ? '' : ` <= $${cap.toFixed(2)} cap`}.`
      : `Spend invariant failed: conflictingIds=[${[...conflicts].join(', ')}], dupAttempts=[${dupAttempts.join(', ')}], missingPreIds=[${missingPreIds.join(', ')}], committed=$${formatCommittedUsd(committedUsd)} vs cap=$${cap ?? 'n/a'}.`,
  };
}

function checkNoOrphans(
  preKill: RecoverySnapshot,
  postKill: RecoverySnapshot | null,
  postRecovery: RecoverySnapshot,
  allowActiveNextWorker = false,
): RecoveryInvariantResult {
  if ([postKill, postRecovery].some((s) => s?.unavailableChecks?.includes('tirion_processes'))) {
    return { name: 'no_orphan_processes', passed: false, detail: 'The process list could not be read, so leftover Tirion processes were not ruled out.' };
  }
  const postKillTirion = postKill?.liveTirionPids.length ?? 0;
  if (allowActiveNextWorker) {
    const preLeasePids = new Set(preKill.activeWorkerLeases.map((l) => l.pid));
    const staleRemaining = postRecovery.activeWorkerLeases.filter((l) => preLeasePids.has(l.pid));
    const staleTirion = postRecovery.liveTirionPids.filter((pid) => preKill.liveTirionPids.includes(pid));
    const passed = postKillTirion === 0 && staleRemaining.length === 0 && staleTirion.length === 0;
    return {
      name: 'no_orphan_processes',
      passed,
      detail: passed
        ? '0 surviving Tirion processes after kill; all pre-kill worker leases released on resume (shift remains active for next scheduled kill).'
        : `Orphan check failed on resume: postKillTirion=${postKillTirion}, stalePreKillLeasesRemaining=${staleRemaining.length}, oldTirionPids=[${staleTirion.join(', ')}].`,
    };
  }
  const postRecTirion = postRecovery.liveTirionPids.length;
  const openLeases = postRecovery.activeWorkerLeases.length;
  const passed = postKillTirion === 0 && postRecTirion === 0 && openLeases === 0;
  return {
    name: 'no_orphan_processes',
    passed,
    detail: passed
      ? '0 surviving Tirion processes after kill and after recovery; 0 unreleased worker leases.'
      : `Orphan check failed: postKillTirion=${postKillTirion}, postRecoveryTirion=${postRecTirion}, openWorkerLeases=${openLeases}.`,
  };
}

function checkShiftDeadlinePreserved(
  pre: RecoverySnapshot,
  post: RecoverySnapshot,
): RecoveryInvariantResult {
  if (!pre.shiftRun || !post.shiftRun) {
    return {
      name: 'shift_deadline_preserved',
      passed: false,
      detail: 'Missing shift_runs record in pre-kill or post-recovery snapshot.',
    };
  }
  const sameShift = pre.shiftRun.shiftId === post.shiftRun.shiftId;
  const sameStart = pre.shiftRun.startedAt === post.shiftRun.startedAt;
  const sameDeadline = pre.shiftRun.deadlineAt === post.shiftRun.deadlineAt;
  const resumed = post.shiftRun.resumeCount > pre.shiftRun.resumeCount;
  const passed = sameShift && sameStart && sameDeadline && resumed;
  return {
    name: 'shift_deadline_preserved',
    passed,
    detail: passed
      ? `Shift ${post.shiftRun.shiftId} resumed (${pre.shiftRun.resumeCount} -> ${post.shiftRun.resumeCount}) keeping startedAt=${post.shiftRun.startedAt} and deadlineAt=${post.shiftRun.deadlineAt}.`
      : `Shift deadline/identity mismatch: pre=(${pre.shiftRun.shiftId}, deadline=${pre.shiftRun.deadlineAt}, resumes=${pre.shiftRun.resumeCount}) vs post=(${post.shiftRun.shiftId}, deadline=${post.shiftRun.deadlineAt}, resumes=${post.shiftRun.resumeCount}).`,
  };
}

function checkInterruptedRunRecovered(
  pre: RecoverySnapshot,
  post: RecoverySnapshot,
  allowActiveNextWorker = false,
): RecoveryInvariantResult {
  const preRunning = pre.omegaRuns.filter((r) => r.status === 'running' || r.status === 'queued');
  const preIds = new Set(preRunning.map((r) => r.nightwatchRunId));
  const recoveredRuns = post.omegaRuns.filter((r) =>
    r.checkpointReasons.some((reason) => isCrewCompletion(reason) || reason.startsWith('recovered_stale:')),
  );
  const stillStuckRunning = post.omegaRuns.filter((r) =>
    (r.status === 'running' && (!allowActiveNextWorker || preIds.has(r.nightwatchRunId))) ||
    (r.status === 'queued' && preIds.has(r.nightwatchRunId)),
  );

  if (preRunning.length === 0) {
    const passed = stillStuckRunning.length === 0;
    return {
      name: 'interrupted_run_recovered',
      passed,
      ...(passed ? { notTested: true } : {}),
      detail: passed
        ? 'No journal step or mailbox delivery was in flight at the kill, so it did not test recovery of interrupted work. Watcher steps are not tracked here; the run log shows any it cut off.'
        : `Post-recovery still has ${stillStuckRunning.length} Omega run(s) stuck in 'running'.`,
    };
  }

  const crewIds = new Set(post.omegaRuns.filter((r) => r.checkpointReasons.some(isCrewCompletion)).map((r) => r.nightwatchRunId));
  const recoveredPreIds = recoveredRuns
    .filter((r) => preIds.has(r.nightwatchRunId))
    .map((r) => r.nightwatchRunId);
  const passed = preRunning.every((r) => recoveredPreIds.includes(r.nightwatchRunId)) && stillStuckRunning.length === 0;
  return {
    name: 'interrupted_run_recovered',
    passed,
    detail: passed
      ? recoveredPreIds.every((id) => crewIds.has(id))
        ? `${recoveredPreIds.length} crew work item(s) in flight at the kill finished after the restart: ${recoveredPreIds.join(', ')}.`
        : `Recovered ${recoveredPreIds.length} interrupted Omega run(s) via recovered_stale checkpoint: ${recoveredPreIds.join(', ')}.`
      : `Interrupted Omega run(s) [${Array.from(preIds).join(', ')}] not cleanly recovered (recovered=[${recoveredPreIds.join(', ')}], stuckRunning=${stillStuckRunning.length}).`,
  };
}

/**
 * Verifies all 5 pull-the-plug recovery proof invariants against pre-kill, optional post-kill,
 * and post-recovery snapshots.
 */
export function verifyPostRecoveryInvariants(params: {
  readonly mode: 'automated_taskkill' | 'manual_reboot';
  readonly preKill: RecoverySnapshot;
  readonly postKill: RecoverySnapshot | null;
  readonly postRecovery: RecoverySnapshot;
  readonly killDelayMs?: number | null;
  readonly killedPid?: number | null;
  readonly killMethod?: string | null;
  readonly allowActiveNextWorker?: boolean;
  readonly previousKills?: readonly RecoverySnapshot[];
}): RecoveryProofVerification {
  const allowActive = params.allowActiveNextWorker === true;
  const invariants: RecoveryInvariantResult[] = [
    checkNoDuplicatePrs(params.postRecovery),
    checkNoDoubleChargedReservations(params.preKill, params.postKill, params.postRecovery, params.previousKills ?? []),
    checkNoOrphans(params.preKill, params.postKill, params.postRecovery, allowActive),
    checkShiftDeadlinePreserved(params.preKill, params.postRecovery),
    checkInterruptedRunRecovered(params.preKill, params.postRecovery, allowActive),
  ];

  return {
    verifiedAt: new Date().toISOString(),
    passed: invariants.every((inv) => inv.passed),
    mode: params.mode,
    killDelayMs: params.killDelayMs ?? null,
    killedPid: params.killedPid ?? null,
    killMethod: params.killMethod ?? null,
    invariants,
    preKill: params.preKill,
    postKill: params.postKill,
    postRecovery: params.postRecovery,
  };
}

function formatDelayLabel(ms: number | null): string {
  if (ms === null) return 'n/a (manual)';
  if (ms >= 60_000) {
    return `${(ms / 60_000).toFixed(2)} min (${(ms / 1000).toFixed(1)}s)`;
  }
  return `${(ms / 1000).toFixed(2)}s`;
}

function invariantRow(inv: RecoveryInvariantResult): string {
  const label = inv.notTested ? 'NOT TESTED' : inv.passed ? 'PASS' : 'FAIL';
  return `| \`${inv.name}\` | **${label}** | ${redactSecrets(inv.detail)} |`;
}

/** With several kills, the interrupted-work row covers all of them rather than only the last. */
function overallInvariants(proof: RecoveryProofVerification): readonly RecoveryInvariantResult[] {
  const cycles = proof.cycles ?? [];
  if (cycles.length < 2) return proof.invariants;
  return proof.invariants.map((inv) => {
    if (inv.name !== 'interrupted_run_recovered') return inv;
    const rows = cycles.flatMap((c) => c.invariants.filter((i) => i.name === inv.name));
    const tested = rows.filter((r) => !r.notTested);
    return {
      name: inv.name,
      passed: rows.every((r) => r.passed),
      ...(tested.length === 0 ? { notTested: true } : {}),
      detail: `Tested in ${tested.length} of ${cycles.length} kills; each kill's own row is below.`,
    };
  });
}

export function renderRecoveryProofMarkdown(proof: RecoveryProofVerification): string {
  const lines: string[] = [
    `# Pull-the-Plug Recovery Proof Report`,
    '',
    `- **Verified At:** ${proof.verifiedAt}`,
    `- **Mode:** \`${proof.mode}\``,
    `- **Overall Verdict:** **${proof.passed ? 'PASS' : 'FAIL'}**`,
    `- **Shift ID:** \`${proof.postRecovery.shiftRun?.shiftId ?? proof.preKill.shiftRun?.shiftId ?? 'unknown'}\``,
    `- **Killed Controller PID:** ${proof.killedPid ?? 'n/a'} (${proof.killMethod ?? 'manual'})`,
    `- **Randomized Kill Delay:** ${formatDelayLabel(proof.killDelayMs)}`,
  ];

  if (proof.recoveryWaitSec !== undefined) {
    lines.push(`- **Recovery wait bound:** ${proof.recoveryWaitSec}s per restart.`);
  }
  if (proof.recoveryTimedOut) lines.push('- Interrupted work did not recover within the wait bound.');
  const executed = proof.executedKills ?? 0;
  if (proof.plannedKills !== undefined && executed < proof.plannedKills) {
    lines.push(`- **Kills:** ${executed}/${proof.plannedKills} planned kills executed — FAIL`);
  }

  if (proof.plannedKills !== undefined && proof.plannedKills > 1) {
    const winLabel = proof.killWindowMin
      ? `[${proof.killWindowMin.min}m, ${proof.killWindowMin.max}m]`
      : 'seconds-mode';
    lines.push(
      `- **Kill Schedule:** ${proof.executedKills ?? 0}/${proof.plannedKills} executed across window ${winLabel} (planned: ${(proof.plannedKillDelaysMs ?? []).map((d) => formatDelayLabel(d)).join(', ')})`,
    );
  }

  lines.push(
    '',
    '## Invariant Checks',
    '',
    '| Invariant | Result | Detail |',
    '| --- | --- | --- |',
  );

  for (const inv of overallInvariants(proof)) lines.push(invariantRow(inv));

  if (proof.cycles && proof.cycles.length > 1) {
    lines.push('', '## Multi-Kill Cycle Breakdown', '');
    for (const cycle of proof.cycles) {
      lines.push(
        `### Kill Cycle #${cycle.cycleIndex} — **${cycle.passed ? 'PASS' : 'FAIL'}** (PID ${cycle.killedPid ?? 'n/a'}, ${cycle.killMethod}, planned ${formatDelayLabel(cycle.plannedDelayMs)}, elapsed ${formatDelayLabel(cycle.actualElapsedMs)})`,
        '',
        ...(cycle.recoveryTimedOut ? ['Interrupted work did not recover within the wait bound.', ''] : []),
        '| Invariant | Result | Detail |',
        '| --- | --- | --- |',
      );
      for (const inv of cycle.invariants) {
        lines.push(invariantRow(inv));
      }
      lines.push('');
    }
  }

  const preSummary = summarizeRecoveryReservations(proof.preKill.unsettledReservations);
  const postRecSummary = summarizeRecoveryReservations(proof.postRecovery.spendReservations);

  lines.push(
    '',
    '## Snapshot Timeline',
    '',
    `- **Pre-Kill (${proof.preKill.capturedAt}):** shift status=\`${proof.preKill.shiftRun?.status ?? 'none'}\`, Omega runs=${proof.preKill.omegaRuns.length} (running=${proof.preKill.omegaRuns.filter((r) => r.status === 'running').length}), unsettled reservations=${preSummary.distinctReservationCount}, active worker leases=${proof.preKill.activeWorkerLeases.length}, live process tree=${proof.preKill.liveProcessTree.length} process(es).`,
  );
  if (proof.postKill) {
    const postKillUnsettled = summarizeRecoveryReservations(proof.postKill.unsettledReservations);
    lines.push(
      `- **Post-Kill (${proof.postKill.capturedAt}):** surviving Tirion PIDs=${proof.postKill.liveTirionPids.length}, Omega running=${proof.postKill.omegaRuns.filter((r) => r.status === 'running').length}, unsettled reservations=${postKillUnsettled.distinctReservationCount}.`,
    );
  }
  lines.push(
    `- **Post-Recovery (${proof.postRecovery.capturedAt}):** shift status=\`${proof.postRecovery.shiftRun?.status ?? 'none'}\`, resumeCount=${proof.postRecovery.shiftRun?.resumeCount ?? 0}, ledger PR candidates=${proof.postRecovery.ledgerPrCandidates.length}, distinct reservations=${postRecSummary.distinctReservationCount} (${postRecSummary.settledCount} settled, committed $${formatCommittedUsd(postRecSummary.committedUsd)}), surviving Tirion PIDs=${proof.postRecovery.liveTirionPids.length}, open worker leases=${proof.postRecovery.activeWorkerLeases.length}.`,
  );

  if (proof.provenance) {
    lines.push(
      '',
      '## Provenance',
      '',
      `- **Rebuilt From:** \`${proof.provenance.rebuiltFrom}\``,
      `- **Original Verified At:** ${proof.provenance.originalVerifiedAt}`,
      `- **Source Shift ID:** \`${proof.provenance.sourceShiftId ?? 'unknown'}\``,
      `- **Source Snapshots:** ${proof.provenance.sourceSnapshots.map((s) => `\`${s}\``).join(', ')}`,
    );
    if (proof.provenance.budgetLogSummary) {
      const b = proof.provenance.budgetLogSummary;
      lines.push(
        `- **Budget Log Breakdown:** ${b.totalEvents} events (${b.reserveEvents} reserve + ${b.settleEvents} settle = ${b.distinctReservations} distinct reservations, committed $${formatCommittedUsd(b.committedUsd)})`,
      );
    }
    lines.push(`- **Note:** ${redactSecrets(proof.provenance.note)}`);
  }

  return `${lines.join('\n')}\n`;
}

function sanitizeSnapshotForExport(snap: RecoverySnapshot): RecoverySnapshot {
  // win32 splits on both separators, so a Windows state path is also stripped when exporting on Linux.
  const base = path.win32.basename(snap.stateDir).replace(/^\.+/, '') || 'state';
  return { ...snap, stateDir: base };
}

export function sanitizeRecoveryProofForExport(proof: RecoveryProofVerification): RecoveryProofVerification {
  return {
    ...proof,
    preKill: sanitizeSnapshotForExport(proof.preKill),
    postKill: proof.postKill ? sanitizeSnapshotForExport(proof.postKill) : null,
    postRecovery: sanitizeSnapshotForExport(proof.postRecovery),
    ...(proof.cycles
      ? {
          cycles: proof.cycles.map((c) => ({
            ...c,
            preKill: sanitizeSnapshotForExport(c.preKill),
            postKill: sanitizeSnapshotForExport(c.postKill),
            postRecovery: sanitizeSnapshotForExport(c.postRecovery),
          })),
        }
      : {}),
  };
}

export function reverifySavedRecoveryProof(
  existing: RecoveryProofVerification,
  options?: { readonly provenance?: RecoveryProofProvenance; readonly verifiedAt?: string },
): RecoveryProofVerification {
  const sourceCycles = existing.cycles && existing.cycles.length > 0 ? existing.cycles : null;
  if (!sourceCycles) {
    const v = verifyPostRecoveryInvariants({
      mode: existing.mode,
      preKill: existing.preKill,
      postKill: existing.postKill,
      postRecovery: existing.postRecovery,
      killDelayMs: existing.killDelayMs,
      killedPid: existing.killedPid,
      killMethod: existing.killMethod,
      allowActiveNextWorker:
        existing.postRecovery.shiftRun?.status === 'running' &&
        existing.postRecovery.activeWorkerLeases.length > 0,
    });
    return {
      ...existing,
      verifiedAt: options?.verifiedAt ?? existing.verifiedAt,
      passed: !existing.recoveryTimedOut && v.passed,
      invariants: v.invariants,
      ...(options?.provenance ? { provenance: options.provenance } : {}),
    };
  }

  const rebuiltCycles: RecoveryKillCycleResult[] = [];
  for (let i = 0; i < sourceCycles.length; i++) {
    const cycle = sourceCycles[i]!;
    const isFinal = i === sourceCycles.length - 1;
    const v = verifyPostRecoveryInvariants({
      mode: existing.mode,
      preKill: cycle.preKill,
      postKill: cycle.postKill,
      postRecovery: cycle.postRecovery,
      killDelayMs: cycle.plannedDelayMs,
      killedPid: cycle.killedPid,
      killMethod: cycle.killMethod,
      allowActiveNextWorker: !isFinal && cycle.postRecovery.shiftRun?.status === 'running',
      previousKills: sourceCycles.slice(0, i).map((c) => c.postKill),
    });
    rebuiltCycles.push({
      ...cycle,
      passed: !cycle.recoveryTimedOut && v.passed,
      invariants: v.invariants,
    });
  }
  const finalCycle = rebuiltCycles[rebuiltCycles.length - 1]!;
  const planned = existing.plannedKills ?? rebuiltCycles.length;
  return {
    ...existing,
    verifiedAt: options?.verifiedAt ?? existing.verifiedAt,
    passed: rebuiltCycles.length === planned && rebuiltCycles.every((c) => c.passed),
    cycles: rebuiltCycles,
    invariants: finalCycle.invariants,
    preKill: finalCycle.preKill,
    postKill: finalCycle.postKill,
    postRecovery: finalCycle.postRecovery,
    ...(options?.provenance ? { provenance: options.provenance } : {}),
  };
}

export interface AutomatedRecoveryProofOptions {
  readonly cliEntryPath: string;
  readonly stateDir: string;
  readonly shiftCliArgs: readonly string[];
  readonly githubPublishRepo?: string;
  readonly minKillDelaySec?: number;
  readonly maxKillDelaySec?: number;
  readonly minKillDelayMin?: number;
  readonly maxKillDelayMin?: number;
  readonly kills?: number;
  readonly waitForActiveWorkerTimeoutSec?: number;
  readonly restartDelayMs?: number;
  readonly recoveryTimeoutSec?: number;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface TrackedShiftChild {
  readonly child: ReturnType<typeof spawn>;
  readonly pid: number | null;
  exited: boolean;
  readonly exitPromise: Promise<void>;
}

function spawnTrackedShiftChild(
  cliEntryPath: string,
  shiftCliArgs: readonly string[],
  stateDir: string,
  runNumber: number,
): TrackedShiftChild {
  const stdoutLogPath = path.join(stateDir, `raw-run-${runNumber}.stdout.log`);
  const stderrLogPath = path.join(stateDir, `raw-run-${runNumber}.stderr.log`);
  const outStream = fs.createWriteStream(stdoutLogPath, { flags: 'a' });
  const errStream = fs.createWriteStream(stderrLogPath, { flags: 'a' });
  const child = spawn(process.execPath, [cliEntryPath, 'shift', ...shiftCliArgs], {
    cwd: path.resolve(path.dirname(cliEntryPath), '..'),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout?.pipe(outStream);
  child.stderr?.pipe(errStream);
  const pid = child.pid ?? null;
  if (pid !== null) {
    fs.writeFileSync(path.join(stateDir, `run-${runNumber}.pid`), `${pid}\n`, 'utf8');
  }

  const tracked: TrackedShiftChild = {
    child,
    pid,
    exited: false,
    exitPromise: Promise.resolve(),
  };
  (tracked as { exitPromise: Promise<void> }).exitPromise = new Promise<void>((resolve) => {
    child.once('close', () => {
      tracked.exited = true;
      outStream.end();
      errStream.end();
      resolve();
    });
  });
  return tracked;
}

async function waitForInFlightOrDelay(params: {
  readonly run: TrackedShiftChild;
  readonly stateDir: string;
  readonly githubPublishRepo?: string;
  readonly unitMode: 'minutes' | 'seconds';
  readonly proofStartMs: number;
  readonly targetOffsetMs: number;
  readonly relativeDelayMs: number;
  readonly waitTimeoutMs: number;
  readonly knownUnsettledReservationIds?: ReadonlySet<string>;
}): Promise<void> {
  if (params.unitMode === 'minutes') {
    const targetWallMs = params.proofStartMs + params.targetOffsetMs;
    while (Date.now() < targetWallMs && !params.run.exited) {
      await sleepMs(Math.min(1_000, Math.max(100, targetWallMs - Date.now())));
    }
    return;
  }

  const knownUnsettled = params.knownUnsettledReservationIds ?? new Set<string>();
  const waitDeadline = Date.now() + params.waitTimeoutMs;
  let activeObserved = false;
  while (Date.now() < waitDeadline && !params.run.exited) {
    const snap = await captureRecoverySnapshot({
      stateDir: params.stateDir,
      phase: 'pre_kill',
      controllerPid: params.run.pid,
      githubPublishRepo: params.githubPublishRepo,
    });
    const hasNewUnsettled = snap.unsettledReservations.some(
      (r) => !knownUnsettled.has(r.reservationId),
    );
    const hasInFlight =
      hasNewUnsettled ||
      snap.activeWorkerLeases.some((l) => l.runId !== CREW_LEASE_RUN_ID) ||
      snap.omegaRuns.some((r) => r.status === 'running');
    if (hasInFlight) {
      activeObserved = true;
      break;
    }
    await sleepMs(1_000);
  }

  if (activeObserved && !params.run.exited) {
    const delayDeadline = Date.now() + params.relativeDelayMs;
    while (Date.now() < delayDeadline && !params.run.exited) {
      await sleepMs(250);
    }
  }
}

export const DEFAULT_RECOVERY_TIMEOUT_SEC = 20 * 60;

function recoveryTimeout(seconds = DEFAULT_RECOVERY_TIMEOUT_SEC): number {
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('recovery timeout must be positive and finite');
  return seconds;
}

/** Wait for the same invariant the verdict uses, not just one checkpoint or a released claim. */
export async function waitForRecovery(params: {
  readonly preKill: RecoverySnapshot;
  readonly stateDir: string;
  readonly githubPublishRepo?: string;
  readonly timeoutSec?: number;
  readonly run?: Pick<TrackedShiftChild, 'pid' | 'exited'>;
}): Promise<{ snapshot: RecoverySnapshot; timedOut: boolean }> {
  const deadline = Date.now() + recoveryTimeout(params.timeoutSec) * 1000;
  const inFlight = params.preKill.omegaRuns.some((r) => r.status === 'running' || r.status === 'queued');
  for (;;) {
    const options = { stateDir: params.stateDir, phase: 'post_recovery' as const, controllerPid: params.run?.pid };
    // Wait on durable local state; querying GitHub and enumerating the whole process tree is for the verdict.
    const snapshot = await captureRecoverySnapshot({ ...options, processTreeInspector: () => [], liveTirionInspector: () => [] });
    const completeSnapshot = () => captureRecoverySnapshot({ ...options, githubPublishRepo: params.githubPublishRepo });
    const recovered = checkInterruptedRunRecovered(params.preKill, snapshot, true).passed;
    const resumed = checkShiftDeadlinePreserved(params.preKill, snapshot).passed;
    const leasesCleared = checkNoOrphans(params.preKill, null, snapshot, true).passed;
    if ((resumed && leasesCleared && recovered) || params.run?.exited ||
        (!params.run && (!inFlight || snapshot.shiftRun?.status === 'completed'))) {
      return { snapshot: await completeSnapshot(), timedOut: false };
    }
    if (Date.now() >= deadline) return { snapshot: await completeSnapshot(), timedOut: true };
    await sleepMs(Math.min(1_000, Math.max(0, deadline - Date.now())));
  }
}

function writeSnapshotJson(filePath: string, snapshot: RecoverySnapshot): void {
  fs.writeFileSync(
    filePath,
    `${redactSecrets(JSON.stringify(snapshot, null, 2))}\n`,
    'utf8',
  );
}

/**
 * Runs a real end-to-end automated pull-the-plug recovery proof supporting 1 or more
 * randomized kills across a seconds- or minutes-based shift window:
 * 1. Launches `shift` with the provided CLI args.
 * 2. For each scheduled kill (1..`kills`), waits until the scheduled random time (or active worker + delay),
 *    snapshots state + process tree, kills the process tree (`taskkill /T /F`), captures post-kill snapshot,
 *    restarts the exact same `shift` command, and verifies all 5 recovery invariants.
 * 3. Writes JSON + Markdown reports inside `stateDir`.
 */
export async function runAutomatedRecoveryProof(
  options: AutomatedRecoveryProofOptions,
): Promise<RecoveryProofVerification> {
  const stateDir = path.resolve(options.stateDir);
  fs.mkdirSync(stateDir, { recursive: true });

  const resolved = resolveKillWindowOptions(options);
  const plannedKillDelaysMs = planKillScheduleMs({
    minDelayMs: resolved.minDelayMs,
    maxDelayMs: resolved.maxDelayMs,
    kills: resolved.kills,
  });
  const recoveryWaitSec = recoveryTimeout(options.recoveryTimeoutSec);
  const waitTimeoutMs = Math.max(30_000, (options.waitForActiveWorkerTimeoutSec ?? 180) * 1000);
  const restartDelayMs = options.restartDelayMs ?? 3_000;
  const proofStartMs = Date.now();

  let runNumber = 1;
  let currentRun = spawnTrackedShiftChild(
    options.cliEntryPath,
    options.shiftCliArgs,
    stateDir,
    runNumber,
  );

  const cycles: RecoveryKillCycleResult[] = [];
  const priorUnsettledIds = new Set<string>();

  for (let i = 0; i < plannedKillDelaysMs.length; i++) {
    if (currentRun.exited) break;

    const plannedDelayMs = plannedKillDelaysMs[i]!;
    const prevDelayMs = i === 0 ? 0 : plannedKillDelaysMs[i - 1]!;
    const relativeDelayMs =
      i === 0 ? plannedDelayMs : Math.max(1_000, plannedDelayMs - prevDelayMs);

    await waitForInFlightOrDelay({
      run: currentRun,
      stateDir,
      githubPublishRepo: options.githubPublishRepo,
      unitMode: resolved.unitMode,
      proofStartMs,
      targetOffsetMs: plannedDelayMs,
      relativeDelayMs,
      waitTimeoutMs,
      knownUnsettledReservationIds: priorUnsettledIds,
    });

    if (currentRun.exited) break;

    const preKill = await captureRecoverySnapshot({
      stateDir,
      phase: 'pre_kill',
      controllerPid: currentRun.pid,
      githubPublishRepo: options.githubPublishRepo,
    });
    for (const r of preKill.unsettledReservations) {
      priorUnsettledIds.add(r.reservationId);
    }
    writeSnapshotJson(path.join(stateDir, `pre-kill-${i + 1}-snapshot.json`), preKill);
    if (i === 0) {
      writeSnapshotJson(path.join(stateDir, 'pre-kill-snapshot.json'), preKill);
    }

    const actualElapsedMs = Date.now() - proofStartMs;
    if (currentRun.pid === null || currentRun.exited) break;
    const kill = await terminateProcessTree(currentRun.pid, { reason: `recovery-proof-ungraceful-kill-${i + 1}` });
    if (!kill.terminated || kill.method === 'already-exited') break;
    const killMethod = kill.method;

    await sleepMs(2_500);

    const postKill = await captureRecoverySnapshot({
      stateDir,
      phase: 'post_kill',
      controllerPid: currentRun.pid,
      githubPublishRepo: options.githubPublishRepo,
    });
    writeSnapshotJson(path.join(stateDir, `post-kill-${i + 1}-snapshot.json`), postKill);
    if (i === 0) {
      writeSnapshotJson(path.join(stateDir, 'post-kill-snapshot.json'), postKill);
    }

    await sleepMs(restartDelayMs);

    runNumber += 1;
    const resumedRun = spawnTrackedShiftChild(
      options.cliEntryPath,
      options.shiftCliArgs,
      stateDir,
      runNumber,
    );

    const isFinalKill = i === plannedKillDelaysMs.length - 1;
    const recovery = await waitForRecovery({
      run: resumedRun, preKill, stateDir, githubPublishRepo: options.githubPublishRepo,
      timeoutSec: recoveryWaitSec,
    });
    let postRecovery = recovery.snapshot;
    if (isFinalKill && !recovery.timedOut) {
      await resumedRun.exitPromise;
      await sleepMs(1_000);
      postRecovery = await captureRecoverySnapshot({
        stateDir,
        phase: 'post_recovery',
        controllerPid: resumedRun.pid,
        githubPublishRepo: options.githubPublishRepo,
      });
    }
    writeSnapshotJson(path.join(stateDir, `post-recovery-${i + 1}-snapshot.json`), postRecovery);

    const cycleVerification = verifyPostRecoveryInvariants({
      mode: 'automated_taskkill',
      preKill,
      postKill,
      postRecovery,
      killDelayMs: plannedDelayMs,
      killedPid: currentRun.pid,
      killMethod,
      allowActiveNextWorker: !isFinalKill && !resumedRun.exited,
      previousKills: cycles.map((cycle) => cycle.postKill),
    });

    cycles.push({
      cycleIndex: i + 1,
      plannedDelayMs,
      actualElapsedMs,
      killedPid: currentRun.pid,
      killMethod,
      passed: !recovery.timedOut && cycleVerification.passed,
      recoveryTimedOut: recovery.timedOut,
      invariants: cycleVerification.invariants,
      preKill,
      postKill,
      postRecovery,
    });

    currentRun = resumedRun;
    if (recovery.timedOut) {
      if (!resumedRun.exited && resumedRun.pid !== null) {
        await terminateProcessTree(resumedRun.pid, { reason: 'recovery-proof recovery timeout' });
      }
      // Do not let a still-open child pipe hold the FAIL report hostage after the timeout.
      resumedRun.child.stdout?.destroy();
      resumedRun.child.stderr?.destroy();
      resumedRun.child.unref();
      break;
    }
  }

  if (!currentRun.exited && !cycles.at(-1)?.recoveryTimedOut) {
    await currentRun.exitPromise;
    await sleepMs(1_000);
  }

  const finalCycle = cycles[cycles.length - 1];
  const fallbackSnap = finalCycle
    ? finalCycle.postRecovery
    : await captureRecoverySnapshot({
        stateDir,
        phase: 'post_recovery',
        controllerPid: currentRun.pid,
        githubPublishRepo: options.githubPublishRepo,
      });

  const verification: RecoveryProofVerification = {
    verifiedAt: new Date().toISOString(),
    passed: cycles.length === resolved.kills && cycles.every((c) => c.passed),
    mode: 'automated_taskkill',
    killDelayMs: finalCycle?.plannedDelayMs ?? plannedKillDelaysMs[0] ?? null,
    killedPid: finalCycle?.killedPid ?? null,
    killMethod: finalCycle?.killMethod ?? 'already-exited',
    recoveryWaitSec,
    recoveryTimedOut: cycles.some((cycle) => cycle.recoveryTimedOut),
    plannedKills: resolved.kills,
    executedKills: cycles.length,
    plannedKillDelaysMs,
    killWindowMin: resolved.killWindowMin,
    cycles,
    invariants: finalCycle?.invariants ?? [],
    preKill: finalCycle?.preKill ?? fallbackSnap,
    postKill: finalCycle?.postKill ?? null,
    postRecovery: finalCycle?.postRecovery ?? fallbackSnap,
  };

  fs.writeFileSync(
    path.join(stateDir, 'recovery-proof-report.json'),
    `${redactSecrets(JSON.stringify(verification, null, 2))}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(stateDir, 'recovery-proof-report.md'),
    renderRecoveryProofMarkdown(verification),
    'utf8',
  );

  // Verify resolveExecutable('taskkill') is exercised on Windows
  if (process.platform === 'win32') {
    resolveExecutable('taskkill');
  }

  return verification;
}
