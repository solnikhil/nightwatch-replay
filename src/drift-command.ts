import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runDriftLane, type DriftSubject } from './drift-lane.js';
import {
  buildDriftReport,
  renderDriftReportMarkdown,
  type DriftReport,
  type DriftReportSubject,
  type DriftSkippedSubject,
} from './drift-report.js';
import { inferLegacyEvidenceKind, verifyFrozenEvidenceIntegrity } from './evidence-freezer.js';
import { resolveExecutable } from './executable-resolver.js';
import { NightwatchLedgerStore } from './ledger-store.js';
import { verifyCommitBoundReceipt } from './receipt.js';
import { evaluateSonarPrCandidateGate } from './sonar-gate.js';
import type { SonarSettings } from './sonar-settings.js';
import { classifySonarWait } from './crew/honest.js';
import type { DriftOutcomeRecord } from './types.js';
import { ProcessTreeRegistry } from './win-process-tree.js';

export const SOURCE_LEDGER_FILE = 'nightwatch-ledger.sqlite';

/** Fetches `refspecs` from `url` into the bare repository `gitDir`. Injectable so tests never use the network. */
export type DriftFetchFn = (params: {
  readonly gitDir: string;
  readonly url: string;
  readonly refspecs: readonly string[];
  readonly signal?: AbortSignal;
}) => void | Promise<void>;

export const gitFetch: DriftFetchFn = async ({ gitDir, url, refspecs, signal }) => {
  signal?.throwIfAborted();
  const registry = new ProcessTreeRegistry();
  let cleanup: Promise<void> | undefined;
  const abort = () => { cleanup = registry.abort('drift-fetch-abort'); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const long = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
    await new Promise<void>((resolve, reject) => {
      const child = execFile(resolveExecutable('git'), [...long, '--git-dir', gitDir, 'fetch', '--no-tags', '--quiet', url, ...refspecs],
        { windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (error) => error ? reject(error) : resolve());
      registry.register(child);
    });
    signal?.throwIfAborted();
  } finally {
    signal?.removeEventListener('abort', abort);
    await cleanup;
  }
};

function runGit(args: readonly string[]): string {
  return execFileSync(resolveExecutable('git'), [...(process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []), ...args], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function hasCommit(gitDir: string, commit: string): boolean {
  try {
    runGit(['--git-dir', gitDir, 'cat-file', '-e', `${commit}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

export interface LoadedSubject {
  readonly subject: DriftSubject;
  readonly prNumber: number;
  readonly sourceStateDir: string;
  readonly createdAt: string;
}

export interface LoadResult {
  readonly subjects: readonly LoadedSubject[];
  readonly skipped: readonly DriftSkippedSubject[];
}

/**
 * Loads receipt-bearing PRs from earlier state directories. Ledgers are opened read-only; a candidate
 * that cannot be used is returned in `skipped` with its reason.
 */
export function loadDriftSubjects(params: {
  readonly receiptDirs: readonly string[];
  readonly prPrefixRepo?: string;
}): LoadResult {
  const valid: LoadedSubject[] = [];
  const skipped: DriftSkippedSubject[] = [];
  const prefix = params.prPrefixRepo ?? '';

  for (const rawDir of params.receiptDirs) {
    const dir = path.resolve(rawDir);
    let ledger: NightwatchLedgerStore;
    try {
      ledger = new NightwatchLedgerStore(path.join(dir, SOURCE_LEDGER_FILE), { readOnly: true });
    } catch (err) {
      skipped.push({ prId: null, sourceStateDir: dir, reason: `ledger could not be opened read-only: ${msg(err)}` });
      continue;
    }
    try {
      const candidates = ledger.listPrCandidates();
      const receipts = new Map(ledger.listReceipts().map((r) => [r.runId, r] as const));
      const bundles = new Map(ledger.listAllEvidenceBundles().map((b) => [b.bundleId, b] as const));
      for (const c of candidates) {
        if (c.prNumber === null || c.prNumber === undefined) {
          skipped.push({ prId: null, sourceStateDir: dir, reason: `run ${c.runId} has no published PR number` });
          continue;
        }
        const prId = `${c.repoFullName ?? prefix}#${c.prNumber}`;
        const fail = (reason: string) => skipped.push({ prId, sourceStateDir: dir, reason });
        const receipt = receipts.get(c.runId);
        if (!receipt) {
          fail(`no receipt for run ${c.runId}`);
          continue;
        }
        const rv = verifyCommitBoundReceipt(receipt);
        if (!rv.valid) {
          fail(`receipt failed integrity check: ${rv.issues.join('; ')}`);
          continue;
        }
        if (receipt.headCommit !== c.headCommit || receipt.baseCommit !== c.baseCommit) {
          fail('receipt commits do not match the published PR candidate');
          continue;
        }
        const bundle = bundles.get(receipt.evidenceBundleId);
        if (!bundle) {
          fail(`evidence bundle ${receipt.evidenceBundleId} is missing from the ledger`);
          continue;
        }
        if (bundle.evidenceSha256 !== receipt.evidenceSha256) {
          fail('evidence bundle digest does not match the receipt');
          continue;
        }
        const bv = verifyFrozenEvidenceIntegrity(bundle);
        if (!bv.valid) {
          fail(`evidence bundle failed integrity check: ${bv.reason ?? 'unknown'}`);
          continue;
        }
        valid.push({
          subject: {
            prId,
            baseCommit: c.baseCommit,
            headCommit: c.headCommit,
            bundle,
            publicTestFiles: publicTestFilesFor(bundle),
          },
          prNumber: c.prNumber,
          sourceStateDir: dir,
          createdAt: c.createdAt,
        });
      }
    } catch (err) {
      skipped.push({ prId: null, sourceStateDir: dir, reason: `ledger could not be read: ${msg(err)}` });
    } finally {
      ledger.close();
    }
  }

  // The same PR in several ledgers: keep the most recently published candidate, report the others.
  const byPr = new Map<string, LoadedSubject[]>();
  for (const s of valid) byPr.set(s.subject.prId, [...(byPr.get(s.subject.prId) ?? []), s]);
  const chosen: LoadedSubject[] = [];
  for (const [prId, group] of byPr) {
    const sorted = [...group].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    chosen.push(sorted[0]);
    for (const loser of sorted.slice(1)) {
      skipped.push({
        prId,
        sourceStateDir: loser.sourceStateDir,
        reason: `same PR also published with head ${sorted[0].subject.headCommit.slice(0, 12)} (from ${sorted[0].sourceStateDir}); this head ${loser.subject.headCommit.slice(0, 12)} is not the published one`,
      });
    }
  }
  return { subjects: chosen, skipped };
}

/** Public test files for a finding: its recorded target test file plus the public test mapping saved with the evidence. */
export function publicTestFilesFor(bundle: { readonly findingJsonPath: string }): string[] {
  try {
    const f = JSON.parse(fs.readFileSync(bundle.findingJsonPath, 'utf8')) as {
      selectedFinding?: { targetTestFile?: string };
      publicTestCoverage?: Array<{ testFile?: string }>;
    };
    const files = [
      f.selectedFinding?.targetTestFile,
      ...(f.publicTestCoverage ?? []).map((c) => c.testFile),
    ].filter((x): x is string => typeof x === 'string' && x.length > 0);
    return [...new Set(files.map((x) => x.replaceAll('\\', '/')))];
  } catch {
    return [];
  }
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface DriftCommandOptions {
  readonly repo: string;
  readonly stateDir: string;
  readonly receiptDirs: readonly string[];
  readonly upstreamUrl: string;
  readonly upstreamRef: string;
  readonly maxSteps?: number;
  readonly prPrefixRepo?: string;
  readonly fetch?: DriftFetchFn;
  /** Observe gates for published PR heads; never use a gate to decide upstream drift. */
  readonly sonarSettings?: SonarSettings;
  readonly sonarFetch?: typeof fetch;
}

export interface DriftCommandResult {
  readonly report: DriftReport;
  readonly reportJsonPath: string;
  readonly reportMarkdownPath: string;
  readonly logPath: string;
  readonly checked: number;
}

export const UPSTREAM_LOCAL_REF = 'refs/nightwatch/upstream';

/** Makes sure `gitDir` is a bare repository. */
export function ensureBareMirror(gitDir: string): void {
  fs.mkdirSync(path.dirname(gitDir), { recursive: true });
  if (!fs.existsSync(path.join(gitDir, 'HEAD'))) runGit(['init', '--bare', '--quiet', gitDir]);
}

/** Fetches the upstream ref into the mirror and returns the commit it now points at. */
export async function fetchUpstreamHead(params: {
  readonly gitDir: string;
  readonly upstreamUrl: string;
  readonly upstreamRef: string;
  readonly fetch?: DriftFetchFn;
  readonly signal?: AbortSignal;
}): Promise<string> {
  const fetchFn = params.fetch ?? gitFetch;
  await fetchFn({
    gitDir: params.gitDir,
    url: params.upstreamUrl,
    refspecs: [`+refs/heads/${params.upstreamRef}:${UPSTREAM_LOCAL_REF}`],
    signal: params.signal,
  });
  params.signal?.throwIfAborted();
  if (!hasCommit(params.gitDir, UPSTREAM_LOCAL_REF)) {
    throw new Error(`upstream ref ${params.upstreamRef} is not available after fetching ${params.upstreamUrl}`);
  }
  return runGit(['--git-dir', params.gitDir, 'rev-parse', UPSTREAM_LOCAL_REF]);
}

/**
 * Brings the PR base and head commits of `loaded` into `gitDir` (from the source mirrors, else upstream).
 * PRs whose commits cannot be found are returned in `skipped`.
 */
export async function prepareDriftSubjects(params: {
  readonly gitDir: string;
  readonly loaded: readonly LoadedSubject[];
  readonly upstreamUrl: string;
  readonly fetch?: DriftFetchFn;
  readonly signal?: AbortSignal;
}): Promise<{ readonly usable: LoadedSubject[]; readonly skipped: DriftSkippedSubject[] }> {
  const { gitDir } = params;
  const fetchFn = params.fetch ?? gitFetch;
  const skipped: DriftSkippedSubject[] = [];
  const options = { upstreamUrl: params.upstreamUrl };
  // Head commits: from the source mirrors where present, else a read-only fetch from upstream.
  const usable: LoadedSubject[] = [];
  let copied = 0;
  for (const s of params.loaded) {
    params.signal?.throwIfAborted();
    const { subject } = s;
    const need = [subject.baseCommit, subject.headCommit];
    if (need.some((c) => !hasCommit(gitDir, c))) {
      const srcMirror = path.join(s.sourceStateDir, 'mirror.git');
      if (fs.existsSync(path.join(srcMirror, 'HEAD'))) {
        try {
          await fetchFn({ gitDir, url: srcMirror, refspecs: [`+refs/*:refs/nightwatch-src/${copied}/*`], signal: params.signal });
        } catch {
          params.signal?.throwIfAborted();
          // fall through to the remote fetch
        }
        copied += 1;
      }
    }
    for (const c of need) {
      if (hasCommit(gitDir, c)) continue;
      try {
        await fetchFn({ gitDir, url: options.upstreamUrl, refspecs: [c], signal: params.signal });
      } catch {
        params.signal?.throwIfAborted();
        // reported below
      }
    }
    const missing = need.filter((c) => !hasCommit(gitDir, c));
    if (missing.length > 0) {
      skipped.push({
        prId: subject.prId,
        sourceStateDir: s.sourceStateDir,
        reason: `commit(s) ${missing.map((c) => c.slice(0, 12)).join(', ')} not available in any source mirror or upstream`,
      });
      continue;
    }
    usable.push(s);
  }
  return { usable, skipped };
}

export async function runDriftCommand(options: DriftCommandOptions): Promise<DriftCommandResult> {
  const stateDir = path.resolve(options.stateDir);
  const receiptDirs = options.receiptDirs.map((d) => path.resolve(d));
  if (receiptDirs.some((d) => d.toLowerCase() === stateDir.toLowerCase())) {
    throw new Error('--state-dir must differ from every --receipts directory: source ledgers are never written to.');
  }
  const loaded = loadDriftSubjects({ receiptDirs, prPrefixRepo: options.prPrefixRepo });
  fs.mkdirSync(stateDir, { recursive: true });
  const gitDir = path.join(stateDir, 'mirror.git');
  ensureBareMirror(gitDir);
  const prepared = await prepareDriftSubjects({
    gitDir,
    loaded: loaded.subjects,
    upstreamUrl: options.upstreamUrl,
    fetch: options.fetch,
  });
  const usable = prepared.usable;
  const skipped = [...loaded.skipped, ...prepared.skipped];
  const upstreamHead = await fetchUpstreamHead({
    gitDir,
    upstreamUrl: options.upstreamUrl,
    upstreamRef: options.upstreamRef,
    fetch: options.fetch,
  });

  const ledger = new NightwatchLedgerStore(path.join(stateDir, SOURCE_LEDGER_FILE));
  const logPath = path.join(stateDir, 'drift.log');
  try {
    const summary = await runDriftLane({
      env: { gitDir, repoRoot: path.resolve(options.repo) },
      ledger,
      upstreamRef: UPSTREAM_LOCAL_REF,
      subjects: usable.map((s) => s.subject),
      maxSteps: options.maxSteps,
      onRecorded: (rec: DriftOutcomeRecord) => {
        fs.appendFileSync(
          logPath,
          `${JSON.stringify({
            loggedAt: new Date().toISOString(),
            prId: rec.prId,
            prHead: rec.prHead,
            upstreamCommit: rec.upstreamCommit,
            outcome: rec.outcome,
            executed: rec.executed,
            evidenceKind: rec.evidenceKind,
            reason: rec.reason,
            conflictFiles: rec.conflictFiles,
            carriedFromCommit: rec.carriedFromCommit,
            method: rec.detail.method ?? null,
            publicTestFilesRan: rec.detail.publicTestFilesRan ?? [],
          })}\n`,
        );
      },
    });

    const reportSubjects: DriftReportSubject[] = [];
    for (const s of usable) {
      const gate = options.sonarSettings ? await evaluateSonarPrCandidateGate({
        settings: options.sonarSettings, pullRequestKey: String(s.prNumber),
        expectedHeadCommit: s.subject.headCommit, fetchImpl: options.sonarFetch, signal: AbortSignal.timeout(10_000),
      }) : undefined;
      reportSubjects.push({
        prId: s.subject.prId,
        baseCommit: s.subject.baseCommit,
        headCommit: s.subject.headCommit,
        sourceStateDir: s.sourceStateDir,
        evidenceKind: inferLegacyEvidenceKind({
          evidenceKind: s.subject.bundle.evidenceKind,
          findingId: s.subject.bundle.findingId,
          ruleId: s.subject.bundle.minimization?.ruleId ?? null,
        }),
        ...(gate ? { sonarGate: { status: classifySonarWait(gate, false), reason: gate.reason } } : {}),
      });
    }
    const report = buildDriftReport({
      upstreamRef: options.upstreamRef,
      upstreamHead,
      stepsProcessedThisRun: summary.stepsProcessed,
      subjects: reportSubjects,
      recordsFor: (prId, head) => ledger.listDriftOutcomes(prId).filter((r) => r.prHead === head),
      skipped,
    });
    const reportJsonPath = path.join(stateDir, 'drift-report.json');
    const reportMarkdownPath = path.join(stateDir, 'drift-report.md');
    fs.writeFileSync(reportJsonPath, `${JSON.stringify(report, null, 2)}\n`);
    fs.writeFileSync(reportMarkdownPath, renderDriftReportMarkdown(report));
    return { report, reportJsonPath, reportMarkdownPath, logPath, checked: summary.checked };
  } finally {
    ledger.close();
  }
}
