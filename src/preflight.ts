import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveExecutable } from './executable-resolver.js';
import { redactSecrets } from './isolation.js';
import { checkCrewState } from './crew/preflight-state.js';
import { scopedTirionPids } from './scoped-tirion.js';
import { acquireControllerLock } from './pipeline.js';
import { parseDurationMs } from './spend-pacing.js';
import type { PublishTargetMode } from './types.js';

export type PreflightSeverity = 'pass' | 'warn' | 'fail';

export interface PreflightCheckItem {
  readonly id: string;
  readonly label: string;
  readonly status: PreflightSeverity;
  readonly summary: string;
  readonly details?: readonly string[];
}

export interface WindowsPowerSettingReport {
  readonly available: boolean;
  readonly activeScheme: string | null;
  readonly acSleepSeconds: number | null;
  readonly dcSleepSeconds: number | null;
  readonly acHibernateSeconds: number | null;
  readonly dcHibernateSeconds: number | null;
  readonly acUnattendedSleepSeconds: number | null;
  readonly warnings: readonly string[];
  readonly modifiedAnySetting: false;
}

export interface PreflightOptions {
  readonly stopFilePath?: string;
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly duration?: string | number;
  readonly budgetUsd?: number;
  readonly perSessionCapUsd?: number;
  readonly tirionProviderProfile?: string;
  readonly sonarHostUrl?: string;
  readonly sonarProjectKey?: string;
  readonly sonarBranch?: string;
  readonly sonarToken?: string;
  readonly publishMode?: PublishTargetMode;
  readonly githubPublishRepo?: string;
  readonly allowExistingStateDir?: boolean;
  /** Drift lane and watch settings of the shift being checked. */
  readonly driftReceiptDirs?: readonly string[];
  readonly driftUpstreamUrl?: string;
  readonly driftUpstreamRef?: string;
  readonly watch?: boolean;
  readonly watchIntervalMin?: number;
  readonly runsDir?: string;
  readonly minDiskFreeGb?: number;
  readonly warnDiskFreeGb?: number;
  /** Injectable test seams (defaults use real host OS / network). */
  readonly platform?: NodeJS.Platform;
  readonly execFileFn?: (file: string, args: readonly string[], cwd?: string) => string;
  readonly resolveExecFn?: typeof resolveExecutable;
  readonly fetchImpl?: typeof fetch;
  readonly statfsFn?: (targetPath: string) => { bavail: number; blocks: number; bsize: number };
}

export interface PreflightReport {
  readonly checkedAt: string;
  readonly ready: boolean;
  readonly counts: {
    readonly pass: number;
    readonly warn: number;
    readonly fail: number;
  };
  readonly checks: readonly PreflightCheckItem[];
  readonly powerSettings: WindowsPowerSettingReport | null;
}

const DEFAULT_MIN_DISK_FREE_GB = 2;
const DEFAULT_WARN_DISK_FREE_GB = 10;

function defaultExecFile(file: string, args: readonly string[], cwd?: string): string {
  return execFileSync(file, [...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function getSystem32Exe(name: string): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows';
  return path.join(systemRoot, 'System32', name);
}

function extractErrorMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
    const stderr = typeof rec.stderr === 'string' ? rec.stderr.trim() : '';
    const stdout = typeof rec.stdout === 'string' ? rec.stdout.trim() : '';
    const msg = typeof rec.message === 'string' ? rec.message.trim() : '';
    return redactSecrets(stderr || stdout || msg || String(err));
  }
  return redactSecrets(String(err));
}

function checkTirionAndProvider(
  opts: PreflightOptions,
  execFn: (file: string, args: readonly string[], cwd?: string) => string,
  resolveFn: typeof resolveExecutable,
): PreflightCheckItem[] {
  const providerProfile = opts.tirionProviderProfile ?? 'claude_code';
  let tirionPath: string;
  try {
    tirionPath = resolveFn('tirion');
  } catch (err) {
    return [
      {
        id: 'tirion_cli',
        label: 'Tirion CLI & Provider',
        status: 'fail',
        summary: `Tirion executable not found: ${extractErrorMessage(err)}`,
      },
    ];
  }

  let versionLine = 'unknown';
  try {
    versionLine = redactSecrets(execFn(tirionPath, ['--version']).trim());
  } catch (err) {
    return [
      {
        id: 'tirion_cli',
        label: 'Tirion CLI & Provider',
        status: 'fail',
        summary: `Tirion executable failed --version: ${extractErrorMessage(err)}`,
        details: [`path=${tirionPath}`],
      },
    ];
  }

  try {
    const providersOut = redactSecrets(execFn(tirionPath, ['providers', 'list']));
    const lines = providersOut.split(/\r?\n/);
    const matchingLine = lines.find((line) => {
      const trimmed = line.trim();
      return trimmed.startsWith(`${providerProfile} `) || trimmed === providerProfile;
    });

    if (!matchingLine) {
      return [
        {
          id: 'tirion_cli',
          label: 'Tirion CLI & Provider',
          status: 'fail',
          summary: `Tirion ${versionLine} found, but provider profile '${providerProfile}' was not listed.`,
          details: [`path=${tirionPath}`],
        },
      ];
    }

    const isOk = matchingLine.includes('+ ok');
    return [
      {
        id: 'tirion_cli',
        label: 'Tirion CLI & Provider',
        status: isOk ? 'pass' : 'fail',
        summary: isOk
          ? `${versionLine} available; provider '${providerProfile}' is configured (+ ok).`
          : `${versionLine} found, but provider '${providerProfile}' is not configured.`,
        details: [`path=${tirionPath}`, `providerRow=${matchingLine.trim()}`],
      },
    ];
  } catch (err) {
    return [
      {
        id: 'tirion_cli',
        label: 'Tirion CLI & Provider',
        status: 'warn',
        summary: `${versionLine} found, but 'tirion providers list' could not be inspected: ${extractErrorMessage(err)}`,
        details: [`path=${tirionPath}`],
      },
    ];
  }
}

export function parseGhAuthScopes(output: string): {
  readonly loggedIn: boolean;
  readonly scopes: readonly string[];
} {
  const loggedIn =
    output.includes('Logged in to github.com') && !output.includes('not logged into');
  const scopeMatch = /Token scopes:\s*([^\r\n]+)/i.exec(output);
  if (!scopeMatch) {
    return { loggedIn, scopes: [] };
  }
  const scopes = scopeMatch[1]
    .split(',')
    .map((s) => s.replaceAll(/['"`\s]/g, ''))
    .filter((s) => s.length > 0);
  return { loggedIn, scopes };
}

function checkGitHubAuth(
  opts: PreflightOptions,
  execFn: (file: string, args: readonly string[], cwd?: string) => string,
  resolveFn: typeof resolveExecutable,
): PreflightCheckItem {
  const publishMode: PublishTargetMode =
    opts.publishMode ?? (opts.githubPublishRepo ? 'github' : 'local');
  let ghPath: string;
  try {
    ghPath = resolveFn('gh');
  } catch (err) {
    return {
      id: 'github_auth',
      label: 'GitHub Auth & Scopes',
      status: publishMode === 'github' ? 'fail' : 'warn',
      summary: `GitHub CLI (gh) not found: ${extractErrorMessage(err)}`,
    };
  }

  try {
    const out = redactSecrets(execFn(ghPath, ['auth', 'status']));
    const parsed = parseGhAuthScopes(out);
    if (!parsed.loggedIn) {
      return {
        id: 'github_auth',
        label: 'GitHub Auth & Scopes',
        status: publishMode === 'github' ? 'fail' : 'warn',
        summary: 'GitHub CLI is not authenticated.',
      };
    }

    const hasRepo = parsed.scopes.includes('repo');
    const hasReadProject = parsed.scopes.includes('read:project');

    if (!hasRepo && publishMode === 'github') {
      return {
        id: 'github_auth',
        label: 'GitHub Auth & Scopes',
        status: 'fail',
        summary: `GitHub token is missing required 'repo' scope for PR publishing (found: ${parsed.scopes.join(', ') || 'none'}).`,
      };
    }

    const details = [
      `publishMode=${publishMode}`,
      `scopes=${parsed.scopes.join(', ') || 'unknown'}`,
    ];
    if (!hasReadProject) {
      details.push(
        "Note: 'read:project' scope absent; PR body refreshes automatically use the REST PATCH fallback.",
      );
    }

    return {
      id: 'github_auth',
      label: 'GitHub Auth & Scopes',
      status: hasRepo ? 'pass' : 'warn',
      summary: hasRepo
        ? `Authenticated to github.com with required 'repo' scope (${parsed.scopes.join(', ')}).`
        : `Authenticated to github.com (local publish mode; 'repo' scope not confirmed).`,
      details,
    };
  } catch (err) {
    return {
      id: 'github_auth',
      label: 'GitHub Auth & Scopes',
      status: publishMode === 'github' ? 'fail' : 'warn',
      summary: `gh auth status failed: ${extractErrorMessage(err)}`,
    };
  }
}

async function checkSonarApiAccess(
  opts: PreflightOptions,
  fetchFn: typeof fetch,
): Promise<PreflightCheckItem> {
  const hostUrl = (opts.sonarHostUrl ?? 'https://sonarcloud.io').replace(/\/$/, '');
  const projectKey = opts.sonarProjectKey ?? 'solnikhil_umami';
  const branch = opts.sonarBranch ?? 'master';
  const token = opts.sonarToken?.trim() || process.env['SONAR_TOKEN']?.trim() || null;

  const url = `${hostUrl}/api/project_branches/list?project=${encodeURIComponent(projectKey)}`;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  try {
    const resp = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) {
      return {
        id: 'sonar_api',
        label: 'SonarCloud API Access',
        status: 'fail',
        summary: `SonarCloud API returned HTTP ${resp.status} for project '${projectKey}'.`,
      };
    }
    const body = (await resp.json()) as {
      branches?: Array<{ name?: string; commit?: { sha?: string }; status?: { qualityGateStatus?: string } }>;
    };
    const branches = body.branches ?? [];
    const matched = branches.find((b) => b.name === branch) ?? branches[0];
    const sha = matched?.commit?.sha?.slice(0, 12) ?? 'unknown';
    return {
      id: 'sonar_api',
      label: 'SonarCloud API Access',
      status: 'pass',
      summary: `Reachable at ${hostUrl} for '${projectKey}' (branch '${matched?.name ?? branch}', analyzed SHA ${sha}).`,
      details: [
        `authMode=${token ? 'bearer_token_present' : 'public_unauthenticated'}`,
        `branchesFound=${branches.length}`,
      ],
    };
  } catch (err) {
    return {
      id: 'sonar_api',
      label: 'SonarCloud API Access',
      status: 'fail',
      summary: `Unable to reach SonarCloud API at ${hostUrl}: ${extractErrorMessage(err)}`,
    };
  }
}

function checkDiskSpace(
  opts: PreflightOptions,
  statfsFn: (targetPath: string) => { bavail: number; blocks: number; bsize: number },
): PreflightCheckItem {
  const minGb = opts.minDiskFreeGb ?? DEFAULT_MIN_DISK_FREE_GB;
  const warnGb = opts.warnDiskFreeGb ?? DEFAULT_WARN_DISK_FREE_GB;
  let probePath = path.resolve(opts.stateDir);
  while (!fs.existsSync(probePath)) {
    const parent = path.dirname(probePath);
    if (parent === probePath) break;
    probePath = parent;
  }

  try {
    const st = statfsFn(probePath);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    const totalBytes = Number(st.blocks) * Number(st.bsize);
    const freeGb = freeBytes / (1024 ** 3);
    const totalGb = totalBytes / (1024 ** 3);
    let status: PreflightSeverity = 'pass';
    if (freeGb < minGb) status = 'fail';
    else if (freeGb < warnGb) status = 'warn';

    return {
      id: 'disk_space',
      label: 'Disk Space',
      status,
      summary: `${freeGb.toFixed(1)} GB free of ${totalGb.toFixed(1)} GB on target volume (min ${minGb} GB, warn < ${warnGb} GB).`,
      details: [`probePath=${probePath}`],
    };
  } catch (err) {
    return {
      id: 'disk_space',
      label: 'Disk Space',
      status: 'warn',
      summary: `Could not query disk space for ${probePath}: ${extractErrorMessage(err)}`,
    };
  }
}

function checkTargetBaseline(
  opts: PreflightOptions,
  execFn: (file: string, args: readonly string[], cwd?: string) => string,
  resolveFn: typeof resolveExecutable,
): PreflightCheckItem {
  const repoRoot = path.resolve(opts.repoRoot);
  if (!fs.existsSync(repoRoot)) {
    return {
      id: 'target_baseline',
      label: 'Target Repository Baseline',
      status: 'fail',
      summary: `Target repository path does not exist: ${repoRoot}`,
    };
  }

  let gitPath: string;
  try {
    gitPath = resolveFn('git');
  } catch (err) {
    return {
      id: 'target_baseline',
      label: 'Target Repository Baseline',
      status: 'fail',
      summary: `git executable not found: ${extractErrorMessage(err)}`,
    };
  }

  try {
    const headSha = execFn(gitPath, ['-C', repoRoot, 'rev-parse', 'HEAD']).trim();
    const porcelain = execFn(gitPath, ['-C', repoRoot, 'status', '--porcelain']).trim();
    const hasNodeModules = fs.existsSync(path.join(repoRoot, 'node_modules'));

    if (porcelain.length > 0) {
      const dirtyCount = porcelain.split(/\r?\n/).filter(Boolean).length;
      return {
        id: 'target_baseline',
        label: 'Target Repository Baseline',
        status: 'fail',
        summary: `Target repo at ${headSha.slice(0, 12)} has ${dirtyCount} uncommitted change(s); baseline must be clean.`,
      };
    }

    if (!hasNodeModules) {
      return {
        id: 'target_baseline',
        label: 'Target Repository Baseline',
        status: 'warn',
        summary: `Target repo is clean at ${headSha.slice(0, 12)}, but node_modules is missing (Vitest public tests will fail until dependencies are installed).`,
      };
    }

    return {
      id: 'target_baseline',
      label: 'Target Repository Baseline',
      status: 'pass',
      summary: `Clean target checkout at ${headSha.slice(0, 12)} with node_modules present.`,
      details: [`headSha=${headSha}`],
    };
  } catch (err) {
    return {
      id: 'target_baseline',
      label: 'Target Repository Baseline',
      status: 'fail',
      summary: `Failed inspecting target git repo: ${extractErrorMessage(err)}`,
    };
  }
}

function checkStateDirAndLock(opts: PreflightOptions): PreflightCheckItem[] {
  const stateDir = path.resolve(opts.stateDir);
  const exists = fs.existsSync(stateDir);
  const entries = exists ? fs.readdirSync(stateDir) : [];

  let stateCheck: PreflightCheckItem;
  if (!exists || entries.length === 0) {
    stateCheck = {
      id: 'state_dir_fresh',
      label: 'Fresh State Directory',
      status: 'pass',
      summary: exists ? 'State directory exists and is empty.' : 'State directory does not exist yet (fresh).',
      details: [`stateDir=${stateDir}`],
    };
  } else if (opts.allowExistingStateDir) {
    stateCheck = {
      id: 'state_dir_fresh',
      label: 'Fresh State Directory',
      status: 'warn',
      summary: `State directory is non-empty (${entries.length} entries); allowed via --allow-existing-state.`,
      details: [`stateDir=${stateDir}`, `entries=${entries.slice(0, 10).join(', ')}`],
    };
  } else {
    stateCheck = {
      id: 'state_dir_fresh',
      label: 'Fresh State Directory',
      status: 'fail',
      summary: `State directory is NOT fresh (${entries.length} existing entries). Use a fresh --state-dir or pass --allow-existing-state for resume.`,
      details: [`stateDir=${stateDir}`, `entries=${entries.slice(0, 10).join(', ')}`],
    };
  }

  const lockFile = path.join(stateDir, 'controller-lock.sqlite');
  let lockCheck: PreflightCheckItem;
  if (!fs.existsSync(lockFile)) {
    lockCheck = {
      id: 'controller_lock',
      label: 'Controller Lock',
      status: 'pass',
      summary: 'No controller-lock.sqlite present.',
    };
  } else {
    try {
      const handle = acquireControllerLock(stateDir);
      handle.close();
      lockCheck = {
        id: 'controller_lock',
        label: 'Controller Lock',
        status: opts.allowExistingStateDir ? 'warn' : 'fail',
        summary:
          'controller-lock.sqlite exists on disk (not actively held, likely from a previous run or crash).',
      };
    } catch {
      lockCheck = {
        id: 'controller_lock',
        label: 'Controller Lock',
        status: 'fail',
        summary: 'controller-lock.sqlite is actively held by another running Nightwatch controller.',
      };
    }
  }

  return [stateCheck, lockCheck];
}

export function parseWindowsTasklistPids(csvOutput: string): number[] {
  const pids: number[] = [];
  for (const rawLine of csvOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('INFO:')) continue;
    const match = /^"[^"]+","(\d+)"/.exec(line);
    if (match) {
      const pid = Number.parseInt(match[1], 10);
      if (Number.isInteger(pid) && pid > 0) {
        pids.push(pid);
      }
    }
  }
  return pids;
}

function checkOrphanedTirionProcesses(
  platform: NodeJS.Platform,
  execFn: (file: string, args: readonly string[], cwd?: string) => string,
  stateDir: string,
): PreflightCheckItem {
  if (platform === 'win32') {
    try {
      const out = execFn(getSystem32Exe('tasklist.exe'), [
        '/FI',
        'IMAGENAME eq tirion.exe',
        '/FO',
        'CSV',
        '/NH',
      ]);
      const pids = scopedTirionPids(stateDir, parseWindowsTasklistPids(out));
      if (pids.length > 0) {
        return {
          id: 'orphan_tirion',
          label: 'Orphaned Tirion Processes',
          status: 'fail',
          summary: `Found ${pids.length} running tirion.exe process(es) from this run: PID ${pids.join(', ')}.`,
        };
      }
      return {
        id: 'orphan_tirion',
        label: 'Orphaned Tirion Processes',
        status: 'pass',
        summary: '0 running tirion.exe processes from this run detected.',
      };
    } catch (err) {
      return {
        id: 'orphan_tirion',
        label: 'Orphaned Tirion Processes',
        status: 'warn',
        summary: `Could not inspect running processes via tasklist: ${extractErrorMessage(err)}`,
      };
    }
  }

  try {
    const out = execFn('/usr/bin/pgrep', ['-x', 'tirion']).trim();
    const pids = scopedTirionPids(stateDir, out.split(/\r?\n/).filter((s) => /^\d+$/.test(s.trim())).map(Number));
    if (pids.length > 0) {
      return {
        id: 'orphan_tirion',
        label: 'Orphaned Tirion Processes',
        status: 'fail',
        summary: `Found ${pids.length} running tirion process(es): PID ${pids.join(', ')}.`,
      };
    }
    return {
      id: 'orphan_tirion',
      label: 'Orphaned Tirion Processes',
      status: 'pass',
      summary: '0 running tirion processes detected.',
    };
  } catch {
    // pgrep exits 1 when no matching processes exist
    return {
      id: 'orphan_tirion',
      label: 'Orphaned Tirion Processes',
      status: 'pass',
      summary: '0 running tirion processes detected.',
    };
  }
}

function checkBudgetConfig(opts: PreflightOptions): PreflightCheckItem {
  const durationInput = opts.duration ?? '6h';
  const budgetUsd = opts.budgetUsd ?? 8.0;
  const perSessionCapUsd = opts.perSessionCapUsd ?? Math.min(0.35, budgetUsd);

  let durationMs: number;
  try {
    durationMs = parseDurationMs(durationInput);
  } catch (err) {
    return {
      id: 'budget_config',
      label: 'Budget & Pacing Config',
      status: 'fail',
      summary: `Invalid shift duration: ${extractErrorMessage(err)}`,
    };
  }

  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) {
    return {
      id: 'budget_config',
      label: 'Budget & Pacing Config',
      status: 'fail',
      summary: `Invalid budgetUsd: ${budgetUsd} (must be > 0).`,
    };
  }
  if (!Number.isFinite(perSessionCapUsd) || perSessionCapUsd <= 0 || perSessionCapUsd > budgetUsd) {
    return {
      id: 'budget_config',
      label: 'Budget & Pacing Config',
      status: 'fail',
      summary: `Invalid perSessionCapUsd: ${perSessionCapUsd} (must be > 0 and <= budgetUsd $${budgetUsd.toFixed(2)}).`,
    };
  }

  const hours = durationMs / 3_600_000;
  const maxHourlyUsd = budgetUsd / Math.max(hours, 1 / 60);
  const maxReservations = Math.floor(budgetUsd / perSessionCapUsd);
  return {
    id: 'budget_config',
    label: 'Budget & Pacing Config',
    status: 'pass',
    summary: `Duration ${hours.toFixed(2)}h · hard cap $${budgetUsd.toFixed(2)} (~$${maxHourlyUsd.toFixed(2)}/hr) · per-session cap $${perSessionCapUsd.toFixed(2)} (${maxReservations} worst-case reservation slots).`,
  };
}

export function parsePowerCfgIndices(output: string): {
  readonly acSeconds: number | null;
  readonly dcSeconds: number | null;
} {
  const acMatch = /Current AC Power Setting Index:\s*0x([0-9a-fA-F]+)/i.exec(output);
  const dcMatch = /Current DC Power Setting Index:\s*0x([0-9a-fA-F]+)/i.exec(output);
  return {
    acSeconds: acMatch ? Number.parseInt(acMatch[1], 16) : null,
    dcSeconds: dcMatch ? Number.parseInt(dcMatch[1], 16) : null,
  };
}

function queryWindowsPowerSetting(
  execFn: (file: string, args: readonly string[], cwd?: string) => string,
  powercfgExe: string,
  subgroup: string,
  setting: string,
): { acSeconds: number | null; dcSeconds: number | null } {
  try {
    const out = execFn(powercfgExe, ['/q', 'SCHEME_CURRENT', subgroup, setting]);
    return parsePowerCfgIndices(out);
  } catch {
    return { acSeconds: null, dcSeconds: null };
  }
}

function formatTimeoutLabel(seconds: number | null): string {
  if (seconds === null) return 'unknown';
  if (seconds === 0) return 'Never (0s)';
  const mins = Math.round(seconds / 60);
  return `${mins} min (${seconds}s)`;
}

function checkWindowsPowerSettings(
  platform: NodeJS.Platform,
  execFn: (file: string, args: readonly string[], cwd?: string) => string,
): { readonly check: PreflightCheckItem; readonly report: WindowsPowerSettingReport | null } {
  if (platform !== 'win32') {
    return {
      check: {
        id: 'windows_power',
        label: 'Host Power & Sleep Settings',
        status: 'pass',
        summary: `Non-Windows host (${platform}); Windows powercfg inspection skipped (read-only).`,
      },
      report: null,
    };
  }

  const powercfgExe = getSystem32Exe('powercfg.exe');
  let activeScheme: string | null = null;
  try {
    activeScheme = execFn(powercfgExe, ['/getactivescheme']).trim();
  } catch (err) {
    return {
      check: {
        id: 'windows_power',
        label: 'Host Power & Sleep Settings',
        status: 'warn',
        summary: `Unable to query Windows power settings via powercfg: ${extractErrorMessage(err)}`,
      },
      report: {
        available: false,
        activeScheme: null,
        acSleepSeconds: null,
        dcSleepSeconds: null,
        acHibernateSeconds: null,
        dcHibernateSeconds: null,
        acUnattendedSleepSeconds: null,
        warnings: ['Could not query powercfg; manually confirm AC sleep/hibernate are disabled before an overnight run.'],
        modifiedAnySetting: false,
      },
    };
  }

  const standby = queryWindowsPowerSetting(execFn, powercfgExe, 'SUB_SLEEP', 'STANDBYIDLE');
  const hibernate = queryWindowsPowerSetting(execFn, powercfgExe, 'SUB_SLEEP', 'HIBERNATEIDLE');
  const unattended = queryWindowsPowerSetting(execFn, powercfgExe, 'SUB_SLEEP', 'UNATTENDSLEEP');

  const warnings: string[] = [];
  if (standby.acSeconds !== null && standby.acSeconds > 0) {
    warnings.push(
      `AC sleep timeout (STANDBYIDLE) is ${formatTimeoutLabel(standby.acSeconds)} — machine may suspend mid-shift while plugged in.`,
    );
  }
  if (hibernate.acSeconds !== null && hibernate.acSeconds > 0) {
    warnings.push(
      `AC hibernate timeout (HIBERNATEIDLE) is ${formatTimeoutLabel(hibernate.acSeconds)} — machine may hibernate mid-shift while plugged in.`,
    );
  }
  if (unattended.acSeconds !== null && unattended.acSeconds > 0) {
    warnings.push(
      `AC unattended sleep timeout (UNATTENDSLEEP) is ${formatTimeoutLabel(unattended.acSeconds)} — unattended wake sessions may sleep early.`,
    );
  }
  if (standby.dcSeconds !== null && standby.dcSeconds > 0) {
    warnings.push(
      `Battery (DC) sleep timeout is ${formatTimeoutLabel(standby.dcSeconds)} — keep the laptop plugged into AC power for the full overnight shift.`,
    );
  }
  if (hibernate.dcSeconds !== null && hibernate.dcSeconds > 0) {
    warnings.push(
      `Battery (DC) hibernate timeout is ${formatTimeoutLabel(hibernate.dcSeconds)} — battery loss/unplugging will suspend the shift.`,
    );
  }

  const report: WindowsPowerSettingReport = {
    available: true,
    activeScheme,
    acSleepSeconds: standby.acSeconds,
    dcSleepSeconds: standby.dcSeconds,
    acHibernateSeconds: hibernate.acSeconds,
    dcHibernateSeconds: hibernate.dcSeconds,
    acUnattendedSleepSeconds: unattended.acSeconds,
    warnings,
    modifiedAnySetting: false,
  };

  const details = [
    `scheme=${activeScheme}`,
    `AC sleep=${formatTimeoutLabel(standby.acSeconds)}, DC sleep=${formatTimeoutLabel(standby.dcSeconds)}`,
    `AC hibernate=${formatTimeoutLabel(hibernate.acSeconds)}, DC hibernate=${formatTimeoutLabel(hibernate.dcSeconds)}`,
    `AC unattended sleep=${formatTimeoutLabel(unattended.acSeconds)}`,
    'No Windows power settings were modified by preflight.',
    ...warnings,
  ];

  return {
    check: {
      id: 'windows_power',
      label: 'Windows Sleep & Power Settings (Read-Only)',
      status: warnings.length > 0 ? 'warn' : 'pass',
      summary:
        warnings.length > 0
          ? `${warnings.length} power/sleep advisory warning(s) detected (settings NOT modified).`
          : 'AC sleep and hibernate are disabled (Never); settings NOT modified.',
      details,
    },
    report,
  };
}

/** Validates the drift lane, watch and runs-dir settings without fetching anything. */
export function checkDriftWatchConfig(options: PreflightOptions): PreflightCheckItem[] {
  const receipts = options.driftReceiptDirs ?? [];
  const given = [receipts.length > 0, Boolean(options.driftUpstreamUrl), Boolean(options.driftUpstreamRef)];
  const anyDrift = given.some(Boolean);
  if (!anyDrift && !options.watch && !options.runsDir) return [];
  const problems: string[] = [];
  const details: string[] = [];
  if (anyDrift && !given.every(Boolean)) {
    problems.push('the drift lane needs --receipts, --upstream-url and --upstream-ref together');
  }
  for (const dir of receipts) {
    if (!fs.existsSync(path.join(dir, 'nightwatch-ledger.sqlite'))) {
      problems.push(`receipts directory ${dir} has no nightwatch-ledger.sqlite`);
    }
  }
  if (options.watchIntervalMin !== undefined && !(options.watchIntervalMin > 0)) {
    problems.push(`--watch-interval-min must be above 0 (got ${options.watchIntervalMin})`);
  }
  if (options.watch && !(anyDrift && given.every(Boolean))) {
    details.push('--watch without a drift lane only reruns flaky suites and waits; no upstream fetches.');
  }
  if (options.runsDir) {
    let probe = path.resolve(options.runsDir);
    while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
    try {
      fs.accessSync(probe, fs.constants.W_OK);
    } catch {
      problems.push(`--runs-dir ${options.runsDir} cannot be created (no write access to ${probe})`);
    }
  }
  details.push(
    `drift=${anyDrift && given.every(Boolean) ? 'on' : 'off'}, watch=${options.watch ? 'on' : 'off'}, interval=${options.watchIntervalMin ?? 15}min, runs-dir=${options.runsDir ?? 'none'}`,
  );
  return [
    {
      id: 'drift_watch_config',
      label: 'Drift lane and watch settings',
      status: problems.length > 0 ? 'fail' : 'pass',
      summary: problems.length > 0 ? problems.join('; ') : 'drift, watch and runs-dir settings are consistent.',
      details,
    },
  ];
}

/**
 * Runs all unattended-shift preflight checks (read-only; never changes OS power settings
 * and never spends Tirion budget or creates PRs).
 */
export async function runPreflightChecks(options: PreflightOptions): Promise<PreflightReport> {
  const platform = options.platform ?? process.platform;
  const execFn = options.execFileFn ?? defaultExecFile;
  const resolveFn = options.resolveExecFn ?? resolveExecutable;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const statfsFn = options.statfsFn ?? ((p: string) => fs.statfsSync(p));

  const checks: PreflightCheckItem[] = [
    ...checkTirionAndProvider(options, execFn, resolveFn),
    checkGitHubAuth(options, execFn, resolveFn),
    await checkSonarApiAccess(options, fetchFn),
    checkDiskSpace(options, statfsFn),
    checkTargetBaseline(options, execFn, resolveFn),
    ...checkStateDirAndLock(options),
    ...(await checkCrewState(options.stateDir, options.stopFilePath)),
    checkOrphanedTirionProcesses(platform, execFn, options.stateDir),
    checkBudgetConfig(options),
    ...checkDriftWatchConfig(options),
  ];

  const power = checkWindowsPowerSettings(platform, execFn);
  checks.push(power.check);

  let pass = 0;
  let warn = 0;
  let fail = 0;
  for (const c of checks) {
    if (c.status === 'pass') pass += 1;
    else if (c.status === 'warn') warn += 1;
    else fail += 1;
  }

  return {
    checkedAt: new Date().toISOString(),
    ready: fail === 0,
    counts: { pass, warn, fail },
    checks,
    powerSettings: power.report,
  };
}

export function formatPreflightReportText(report: PreflightReport): string {
  const lines: string[] = [
    `Nightwatch Replay Preflight (${report.checkedAt})`,
    `Overall: ${report.ready ? 'READY' : 'BLOCKED'} (pass=${report.counts.pass}, warn=${report.counts.warn}, fail=${report.counts.fail})`,
    '',
  ];
  for (const c of report.checks) {
    const tag = c.status.toUpperCase().padEnd(4, ' ');
    lines.push(`[${tag}] ${c.label}: ${c.summary}`);
    if (c.details) {
      for (const d of c.details) {
        lines.push(`       - ${d}`);
      }
    }
  }
  return lines.join('\n');
}
