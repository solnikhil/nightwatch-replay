import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveExecutable } from './executable-resolver.js';
import { listOpenGitHubPrs, type OpenGitHubPrInfo } from './github-publisher.js';
import { redactSecrets } from './isolation.js';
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
}

export interface RecoverySnapshot {
  readonly capturedAt: string;
  readonly phase: 'pre_kill' | 'post_kill' | 'post_recovery';
  readonly stateDir: string;
  readonly controllerPid: number | null;
  readonly shiftRun: ShiftRunRecord | null;
  readonly omegaRuns: readonly OmegaRunSnapshotItem[];
  readonly spendReservations: readonly SpendReservation[];
  readonly unsettledReservations: readonly SpendReservation[];
  readonly activeWorkerLeases: readonly ActiveWorkerLeaseRecord[];
  readonly ledgerPrCandidates: readonly PrCandidateRecord[];
  readonly openGitHubPrs: readonly OpenGitHubPrInfo[];
  readonly liveProcessTree: readonly ProcessTreeNode[];
  readonly liveTirionPids: readonly number[];
}

export interface RecoveryInvariantResult {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface RecoveryProofVerification {
  readonly verifiedAt: string;
  readonly passed: boolean;
  readonly mode: 'automated_taskkill' | 'manual_reboot';
  readonly killDelayMs: number | null;
  readonly killedPid: number | null;
  readonly killMethod: string | null;
  readonly invariants: readonly RecoveryInvariantResult[];
  readonly preKill: RecoverySnapshot;
  readonly postKill: RecoverySnapshot | null;
  readonly postRecovery: RecoverySnapshot;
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
  if (process.platform === 'win32') {
    try {
      const out = execFileSync(
        getSystem32Exe('tasklist.exe'),
        ['/FI', 'IMAGENAME eq tirion.exe', '/FO', 'CSV', '/NH'],
        { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
      );
      return parseWindowsTasklistPids(out);
    } catch {
      return [];
    }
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
  } catch {
    return [];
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
    const ledger = new NightwatchLedgerStore(ledgerPath);
    try {
      shiftRun = ledger.getLatestShiftRun() ?? null;
      spendReservations = ledger.listAllSpendReservations();
      activeWorkerLeases = ledger.listUnreleasedWorkerLeases();
      ledgerPrCandidates = ledger.listPrCandidates();
    } finally {
      ledger.close();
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

  let openGitHubPrs: OpenGitHubPrInfo[] = [];
  if (params.githubPublishRepo) {
    try {
      openGitHubPrs = params.openPrsLoader
        ? [...params.openPrsLoader(params.githubPublishRepo)]
        : listOpenGitHubPrs({ repoFullName: params.githubPublishRepo });
    } catch {
      openGitHubPrs = [];
    }
  }

  const inspectTree = params.processTreeInspector ?? inspectLiveProcessTree;
  const inspectTirion = params.liveTirionInspector ?? listLiveTirionPids;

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
    liveTirionPids: inspectTirion(),
  };
}

function checkNoDuplicatePrs(post: RecoverySnapshot): RecoveryInvariantResult {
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

function checkNoDoubleChargedReservations(
  pre: RecoverySnapshot,
  post: RecoverySnapshot,
): RecoveryInvariantResult {
  const seenAttempts = new Set<string>();
  const dupAttempts: string[] = [];
  for (const res of post.spendReservations) {
    const key = `${res.runId}#${res.attemptIndex}`;
    if (seenAttempts.has(key)) {
      dupAttempts.push(key);
    }
    seenAttempts.add(key);
  }

  const postById = new Map(post.spendReservations.map((r) => [r.reservationId, r]));
  const missingPreIds: string[] = [];
  for (const preUnsettled of pre.unsettledReservations) {
    if (!postById.has(preUnsettled.reservationId)) {
      missingPreIds.push(preUnsettled.reservationId);
    }
  }

  const settledUsd = post.spendReservations.reduce((sum, r) => sum + (r.settledUsd ?? 0), 0);
  const unsettledUsd = post.spendReservations
    .filter((r) => r.status === 'reserved')
    .reduce((sum, r) => sum + r.reservedUsd, 0);
  const committedUsd = Number((settledUsd + unsettledUsd).toFixed(6));
  const cap = post.shiftRun?.budgetCapUsd ?? null;
  const withinCap = cap === null || committedUsd <= cap + 1e-6;

  const passed = dupAttempts.length === 0 && missingPreIds.length === 0 && withinCap;
  return {
    name: 'no_double_charged_reservations',
    passed,
    detail: passed
      ? `All ${post.spendReservations.length} spend reservations unique; ${pre.unsettledReservations.length} pre-kill unsettled reservation(s) preserved; committed $${committedUsd.toFixed(4)}${cap === null ? '' : ` <= $${cap.toFixed(2)} cap`}.`
      : `Spend invariant failed: dupAttempts=[${dupAttempts.join(', ')}], missingPreIds=[${missingPreIds.join(', ')}], committed=$${committedUsd.toFixed(4)} vs cap=$${cap ?? 'n/a'}.`,
  };
}

function checkNoOrphans(
  postKill: RecoverySnapshot | null,
  postRecovery: RecoverySnapshot,
): RecoveryInvariantResult {
  const postKillTirion = postKill?.liveTirionPids.length ?? 0;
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
): RecoveryInvariantResult {
  const preRunning = pre.omegaRuns.filter((r) => r.status === 'running' || r.status === 'queued');
  const recoveredRuns = post.omegaRuns.filter((r) =>
    r.checkpointReasons.some((reason) => reason.startsWith('recovered_stale:')),
  );
  const stillStuckRunning = post.omegaRuns.filter((r) => r.status === 'running');

  if (preRunning.length === 0) {
    const passed = stillStuckRunning.length === 0;
    return {
      name: 'interrupted_run_recovered',
      passed,
      detail: passed
        ? `No Omega run was mid-flight at kill time (shift was between tasks); shift resumed cleanly with 0 stuck running Omega runs.`
        : `Post-recovery still has ${stillStuckRunning.length} Omega run(s) stuck in 'running'.`,
    };
  }

  const preIds = new Set(preRunning.map((r) => r.nightwatchRunId));
  const recoveredPreIds = recoveredRuns
    .filter((r) => preIds.has(r.nightwatchRunId))
    .map((r) => r.nightwatchRunId);
  const passed = recoveredPreIds.length > 0 && stillStuckRunning.length === 0;
  return {
    name: 'interrupted_run_recovered',
    passed,
    detail: passed
      ? `Recovered ${recoveredPreIds.length} interrupted Omega run(s) via recovered_stale checkpoint: ${recoveredPreIds.join(', ')}.`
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
}): RecoveryProofVerification {
  const invariants: RecoveryInvariantResult[] = [
    checkNoDuplicatePrs(params.postRecovery),
    checkNoDoubleChargedReservations(params.preKill, params.postRecovery),
    checkNoOrphans(params.postKill, params.postRecovery),
    checkShiftDeadlinePreserved(params.preKill, params.postRecovery),
    checkInterruptedRunRecovered(params.preKill, params.postRecovery),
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

export function renderRecoveryProofMarkdown(proof: RecoveryProofVerification): string {
  const lines: string[] = [
    `# Pull-the-Plug Recovery Proof Report`,
    '',
    `- **Verified At:** ${proof.verifiedAt}`,
    `- **Mode:** \`${proof.mode}\``,
    `- **Overall Verdict:** **${proof.passed ? 'PASS' : 'FAIL'}**`,
    `- **Shift ID:** \`${proof.postRecovery.shiftRun?.shiftId ?? proof.preKill.shiftRun?.shiftId ?? 'unknown'}\``,
    `- **Killed Controller PID:** ${proof.killedPid ?? 'n/a'} (${proof.killMethod ?? 'manual'})`,
    `- **Randomized Kill Delay:** ${proof.killDelayMs === null ? 'n/a (manual)' : `${(proof.killDelayMs / 1000).toFixed(2)}s after active worker detected`}`,
    '',
    '## Invariant Checks',
    '',
    '| Invariant | Result | Detail |',
    '| --- | --- | --- |',
  ];

  for (const inv of proof.invariants) {
    lines.push(`| \`${inv.name}\` | **${inv.passed ? 'PASS' : 'FAIL'}** | ${redactSecrets(inv.detail)} |`);
  }

  lines.push(
    '',
    '## Snapshot Timeline',
    '',
    `- **Pre-Kill (${proof.preKill.capturedAt}):** shift status=\`${proof.preKill.shiftRun?.status ?? 'none'}\`, Omega runs=${proof.preKill.omegaRuns.length} (running=${proof.preKill.omegaRuns.filter((r) => r.status === 'running').length}), unsettled reservations=${proof.preKill.unsettledReservations.length}, active worker leases=${proof.preKill.activeWorkerLeases.length}, live process tree=${proof.preKill.liveProcessTree.length} process(es).`,
  );
  if (proof.postKill) {
    lines.push(
      `- **Post-Kill (${proof.postKill.capturedAt}):** surviving Tirion PIDs=${proof.postKill.liveTirionPids.length}, Omega running=${proof.postKill.omegaRuns.filter((r) => r.status === 'running').length}, unsettled reservations=${proof.postKill.unsettledReservations.length}.`,
    );
  }
  lines.push(
    `- **Post-Recovery (${proof.postRecovery.capturedAt}):** shift status=\`${proof.postRecovery.shiftRun?.status ?? 'none'}\`, resumeCount=${proof.postRecovery.shiftRun?.resumeCount ?? 0}, ledger PR candidates=${proof.postRecovery.ledgerPrCandidates.length}, reservations=${proof.postRecovery.spendReservations.length}, surviving Tirion PIDs=${proof.postRecovery.liveTirionPids.length}, open worker leases=${proof.postRecovery.activeWorkerLeases.length}.`,
  );

  return `${lines.join('\n')}\n`;
}

export interface AutomatedRecoveryProofOptions {
  readonly cliEntryPath: string;
  readonly stateDir: string;
  readonly shiftCliArgs: readonly string[];
  readonly githubPublishRepo?: string;
  readonly minKillDelaySec?: number;
  readonly maxKillDelaySec?: number;
  readonly waitForActiveWorkerTimeoutSec?: number;
  readonly restartDelayMs?: number;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spawnShiftChild(
  cliEntryPath: string,
  shiftCliArgs: readonly string[],
  stdoutLogPath: string,
  stderrLogPath: string,
) {
  const outStream = fs.createWriteStream(stdoutLogPath, { flags: 'a' });
  const errStream = fs.createWriteStream(stderrLogPath, { flags: 'a' });
  const child = spawn(process.execPath, [cliEntryPath, 'shift', ...shiftCliArgs], {
    cwd: path.resolve(path.dirname(cliEntryPath), '..'),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout?.pipe(outStream);
  child.stderr?.pipe(errStream);
  return { child, outStream, errStream };
}

/**
 * Runs a real end-to-end automated pull-the-plug recovery proof:
 * 1. Launches `shift` with the provided CLI args.
 * 2. Waits until an active worker reservation/Omega run is in flight, then waits a randomized delay.
 * 3. Captures pre-kill snapshot, terminates the entire process tree (`taskkill /T /F`), captures post-kill snapshot.
 * 4. Restarts the exact same `shift` command against the same state dir and waits for clean completion.
 * 5. Verifies all 5 recovery invariants and writes JSON + Markdown reports inside `stateDir`.
 */
export async function runAutomatedRecoveryProof(
  options: AutomatedRecoveryProofOptions,
): Promise<RecoveryProofVerification> {
  const stateDir = path.resolve(options.stateDir);
  fs.mkdirSync(stateDir, { recursive: true });

  const minDelayMs = Math.max(1_000, Math.round((options.minKillDelaySec ?? 5) * 1000));
  const maxDelayMs = Math.max(minDelayMs, Math.round((options.maxKillDelaySec ?? 20) * 1000));
  const killDelayMs = pickRandomKillDelayMs(minDelayMs, maxDelayMs);
  const waitTimeoutMs = Math.max(30_000, (options.waitForActiveWorkerTimeoutSec ?? 180) * 1000);

  const run1 = spawnShiftChild(
    options.cliEntryPath,
    options.shiftCliArgs,
    path.join(stateDir, 'raw-run-1.stdout.log'),
    path.join(stateDir, 'raw-run-1.stderr.log'),
  );
  const pid1 = run1.child.pid ?? null;
  if (pid1 !== null) {
    fs.writeFileSync(path.join(stateDir, 'run-1.pid'), `${pid1}\n`, 'utf8');
  }

  let run1Exited = false;
  run1.child.once('close', () => {
    run1Exited = true;
    run1.outStream.end();
    run1.errStream.end();
  });

  // Poll until an active unsettled reservation or running Omega run is observed
  const waitDeadline = Date.now() + waitTimeoutMs;
  let activeObserved = false;
  while (Date.now() < waitDeadline && !run1Exited) {
    const snap = await captureRecoverySnapshot({
      stateDir,
      phase: 'pre_kill',
      controllerPid: pid1,
      githubPublishRepo: options.githubPublishRepo,
    });
    const hasInFlight =
      snap.unsettledReservations.length > 0 ||
      snap.activeWorkerLeases.length > 0 ||
      snap.omegaRuns.some((r) => r.status === 'running');
    if (hasInFlight) {
      activeObserved = true;
      break;
    }
    await sleepMs(1_000);
  }

  if (activeObserved && !run1Exited) {
    const delayDeadline = Date.now() + killDelayMs;
    while (Date.now() < delayDeadline && !run1Exited) {
      await sleepMs(500);
    }
  }

  const preKill = await captureRecoverySnapshot({
    stateDir,
    phase: 'pre_kill',
    controllerPid: pid1,
    githubPublishRepo: options.githubPublishRepo,
  });
  fs.writeFileSync(
    path.join(stateDir, 'pre-kill-snapshot.json'),
    `${redactSecrets(JSON.stringify(preKill, null, 2))}\n`,
    'utf8',
  );

  let killMethod = 'already-exited';
  if (pid1 !== null && !run1Exited) {
    const killRes = await terminateProcessTree(pid1, {
      reason: 'recovery-proof-ungraceful-kill',
    });
    killMethod = killRes.method;
  }

  // Brief settle for OS process teardown
  await sleepMs(2_500);

  const postKill = await captureRecoverySnapshot({
    stateDir,
    phase: 'post_kill',
    controllerPid: pid1,
    githubPublishRepo: options.githubPublishRepo,
  });
  fs.writeFileSync(
    path.join(stateDir, 'post-kill-snapshot.json'),
    `${redactSecrets(JSON.stringify(postKill, null, 2))}\n`,
    'utf8',
  );

  await sleepMs(options.restartDelayMs ?? 3_000);

  // Restart exact same shift command against same state dir
  const run2 = spawnShiftChild(
    options.cliEntryPath,
    options.shiftCliArgs,
    path.join(stateDir, 'raw-run-2.stdout.log'),
    path.join(stateDir, 'raw-run-2.stderr.log'),
  );
  const pid2 = run2.child.pid ?? null;
  if (pid2 !== null) {
    fs.writeFileSync(path.join(stateDir, 'run-2.pid'), `${pid2}\n`, 'utf8');
  }

  await new Promise<void>((resolve) => {
    run2.child.once('close', () => {
      run2.outStream.end();
      run2.errStream.end();
      resolve();
    });
  });

  await sleepMs(1_000);

  const postRecovery = await captureRecoverySnapshot({
    stateDir,
    phase: 'post_recovery',
    controllerPid: pid2,
    githubPublishRepo: options.githubPublishRepo,
  });

  const verification = verifyPostRecoveryInvariants({
    mode: 'automated_taskkill',
    preKill,
    postKill,
    postRecovery,
    killDelayMs,
    killedPid: pid1,
    killMethod,
  });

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
