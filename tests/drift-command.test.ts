import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { gitFetch, loadDriftSubjects, runDriftCommand, type DriftFetchFn } from '../src/drift-command.js';
import { buildDriftEntry, renderDriftReportMarkdown, buildDriftReport } from '../src/drift-report.js';
import { resolveExecutable } from '../src/executable-resolver.js';
import { sha256File, sha256String } from '../src/isolation.js';
import { NightwatchLedgerStore } from '../src/ledger-store.js';
import { computeReceiptDigest } from '../src/receipt.js';
import type { CommitBoundReceipt, DriftOutcomeRecord, EvidenceKind, FrozenEvidenceBundle } from '../src/types.js';

const tmpRoots: string[] = [];
function tmp(prefix: string): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpRoots.push(d);
  return d;
}
afterAll(() => {
  for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    resolveExecutable('git'),
    ['-c', 'user.name=T', '-c', 'user.email=t@local.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', windowsHide: true },
  ).trim();
}

const FINDING_ID = 'drift_cmd_finding';
const BASE_TARGET = ['export function add(a, b) {', '  return a - b;', '}', '// pad', ''].join('\n');
const FIXED_TARGET = BASE_TARGET.replace('return a - b;', 'return a + b;');

const REPRO = `
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const wt = process.env.NIGHTWATCH_TARGET_WORKTREE;
let results = [];
try {
  const mod = await import(pathToFileURL(path.join(wt, 'src/target.mjs')).href);
  if (mod.add(2, 2) !== 4) throw new Error('add(2,2) expected 4');
  results.push({ name: 'add', kind: 'defect', passed: true });
} catch (e) {
  results.push({ name: 'add', kind: 'defect', passed: false, error: e.message });
}
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ findingId: '${FINDING_ID}', total: results.length, passed: results.length - failed, failed, results }));
process.exit(failed ? 1 : 0);
`;

function makeBundle(kind: EvidenceKind, tag: string): FrozenEvidenceBundle {
  const dir = path.join(tmp('drift-cmd-evidence-'), 'evidence');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'repro.test.mjs'), REPRO);
  fs.writeFileSync(
    path.join(dir, 'finding.json'),
    JSON.stringify({ file: 'src/target.mjs', evidenceSnippet: 'export function add(a, b) {' }),
  );
  const files = ['repro.test.mjs', 'finding.json'].map((relativePath) => ({
    relativePath,
    sha256: sha256File(path.join(dir, relativePath)),
    bytes: fs.statSync(path.join(dir, relativePath)).size,
  }));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(files));
  return {
    bundleId: `ev_${tag}_${crypto.randomBytes(3).toString('hex')}`,
    runId: `run_${tag}`,
    findingId: FINDING_ID,
    evidenceKind: kind,
    repoRoot: dir,
    baseCommit: 'unused',
    evidenceDir: dir,
    reproTestPath: path.join(dir, 'repro.test.mjs'),
    findingJsonPath: path.join(dir, 'finding.json'),
    manifestPath: path.join(dir, 'manifest.json'),
    evidenceSha256: sha256String(JSON.stringify(files)),
    files,
    frozenAt: new Date().toISOString(),
  };
}

function makeReceipt(bundle: FrozenEvidenceBundle, base: string, head: string, key: string): CommitBoundReceipt {
  const unsigned = {
    receiptId: `receipt_${bundle.runId}`,
    schemaVersion: 1,
    verifierVersion: 'test',
    evidenceKind: bundle.evidenceKind,
    runId: bundle.runId,
    omegaRunId: 'omega',
    omegaProofReceiptId: 'omega-proof',
    findingId: bundle.findingId,
    findingFingerprint: 'fp',
    repoRoot: 'unused',
    baseCommit: base,
    headCommit: head,
    evidenceBundleId: bundle.bundleId,
    evidenceSha256: bundle.evidenceSha256,
    patchSha256: 'patch',
    protectedTestsDigest: 'digest',
    protectedTestsPreserved: true,
    additiveTestFiles: [],
    differentialVerdict: 'fixed',
    baseReproducedDefect: true,
    headFixedDefect: true,
    headPublicTestsPassed: true,
    sonarGate: { status: 'passed', commitBound: true },
    prState: 'draft',
    prIdempotencyKey: key,
    spendSummary: { maxBudgetUsd: 1, totalReservedUsd: 0, totalSettledUsd: 0, attemptsUsed: 1, maxAttempts: 1 },
    issuedAt: new Date().toISOString(),
  } as unknown as Omit<CommitBoundReceipt, 'receiptDigest'>;
  return { ...unsigned, receiptDigest: computeReceiptDigest(unsigned) };
}

interface PrSpec {
  readonly prNumber: number;
  readonly head: string;
  readonly kind?: EvidenceKind;
  readonly createdAt?: string;
  readonly tamper?: boolean;
}

/** Writes a finished earlier state directory (real SQLite ledger, real evidence files). */
function makeSourceState(base: string, specs: readonly PrSpec[], mirrorFrom?: string): string {
  const dir = tmp('drift-cmd-source-');
  const ledger = new NightwatchLedgerStore(path.join(dir, 'nightwatch-ledger.sqlite'));
  for (const s of specs) {
    const bundle = makeBundle(s.kind ?? 'behavioral_replay', `pr${s.prNumber}_${s.head.slice(0, 6)}`);
    const key = `key_${bundle.runId}`;
    ledger.saveEvidenceBundle(bundle);
    const receipt = makeReceipt(bundle, base, s.head, key);
    ledger.saveReceipt(s.tamper ? { ...receipt, patchSha256: 'tampered-after-signing' } : receipt);
    ledger.stagePrCandidateIdempotent({
      idempotencyKey: key,
      runId: bundle.runId,
      findingId: FINDING_ID,
      baseCommit: base,
      headCommit: s.head,
      branchName: `nightwatch/${bundle.runId}`,
      prState: 'draft',
      sonarStatus: 'passed',
      title: 'fix',
      bodyMarkdown: 'body',
      publishMode: 'github_draft_pr',
      prNumber: s.prNumber,
      prUrl: `https://example.invalid/pull/${s.prNumber}`,
      repoFullName: 'owner/name',
    });
  }
  ledger.close();
  if (mirrorFrom) fs.cpSync(mirrorFrom, path.join(dir, 'mirror.git'), { recursive: true });
  return dir;
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!f.isFile()) continue;
    const abs = path.join(f.parentPath, f.name);
    out[path.relative(dir, abs)] = sha256File(abs);
  }
  return out;
}

interface Fixture {
  readonly upstreamGit: string;
  readonly base: string;
  readonly head1: string;
  readonly head2: string;
  readonly head3: string;
  readonly u1: string;
  readonly u2: string;
  readonly sourceA: string;
  readonly sourceB: string;
}

function makeFixture(): Fixture {
  const root = tmp('drift-cmd-repo-');
  const work = path.join(root, 'work');
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  const upstreamGit = path.join(root, 'upstream.git');
  git(work, 'init', '-q', '-b', 'main', '--separate-git-dir', upstreamGit);
  fs.writeFileSync(path.join(work, 'src', 'target.mjs'), BASE_TARGET);
  fs.writeFileSync(path.join(work, 'other.txt'), 'one\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'base');
  const base = git(work, 'rev-parse', 'HEAD');
  const branch = (name: string, file: string, content: string): string => {
    git(work, 'checkout', '-q', '-b', name, base);
    fs.writeFileSync(path.join(work, file), content);
    git(work, 'commit', '-q', '-am', name);
    const head = git(work, 'rev-parse', 'HEAD');
    git(work, 'checkout', '-q', 'main');
    return head;
  };
  const head1 = branch('pr-fix', 'src/target.mjs', FIXED_TARGET);
  const head2 = branch('pr-fix-alt', 'src/target.mjs', FIXED_TARGET.replace('// pad', '// pad alt'));
  const head3 = branch('pr-other', 'other.txt', 'two\n');
  const advance = (file: string, content: string, msg: string): string => {
    fs.writeFileSync(path.join(work, file), content);
    git(work, 'commit', '-q', '-am', msg);
    return git(work, 'rev-parse', 'HEAD');
  };
  const u1 = advance('other.txt', 'three\n', 'upstream touches other.txt');
  const u2 = advance('src/target.mjs', FIXED_TARGET, 'upstream fixes add');
  // Only the first earlier state kept a mirror; its heads must be copied, not refetched.
  const sourceA = makeSourceState(
    base,
    [
      { prNumber: 11, head: head1, createdAt: 'a' },
      { prNumber: 12, head: head2, tamper: true },
    ],
    upstreamGit,
  );
  const sourceB = makeSourceState(base, [
    { prNumber: 13, head: head3 },
    { prNumber: 11, head: head2 },
  ]);
  return { upstreamGit, base, head1, head2, head3, u1, u2, sourceA, sourceB };
}

const fixture = makeFixture();

function localOnlyFetch(calls: string[]): DriftFetchFn {
  return (p) => {
    calls.push(p.url);
    // Every url used in these tests is a local path; reaching a network url is a test failure.
    expect(fs.existsSync(p.url)).toBe(true);
    return gitFetch(p);
  };
}

function readLog(stateDir: string): Array<{ prId: string; upstreamCommit: string; outcome: string; executed: boolean }> {
  const p = path.join(stateDir, 'drift.log');
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

describe('drift command: loading', () => {
  it('loads from two ledgers read-only, skips a tampered receipt with its reason, and dedupes a PR in both', () => {
    const before = [snapshot(fixture.sourceA), snapshot(fixture.sourceB)];
    const loaded = loadDriftSubjects({ receiptDirs: [fixture.sourceA, fixture.sourceB] });

    const ids = loaded.subjects.map((s) => s.subject.prId).sort();
    expect(ids).toEqual(['owner/name#11', 'owner/name#13']);
    const tampered = loaded.skipped.find((s) => s.prId === 'owner/name#12');
    expect(tampered?.reason).toMatch(/receipt failed integrity check: Receipt digest mismatch/);
    // PR 11 is in both ledgers with different heads: exactly one is used, the other is reported.
    const dup = loaded.skipped.filter((s) => s.prId === 'owner/name#11');
    expect(dup).toHaveLength(1);
    expect(dup[0].reason).toMatch(/not the published one/);

    const after = [snapshot(fixture.sourceA), snapshot(fixture.sourceB)];
    // The ledger files themselves are byte-for-byte unchanged and no file was added or removed apart
    // from SQLite's transient shared-memory file.
    const ignoreShm = (o: Record<string, string>) =>
      Object.fromEntries(Object.entries(o).filter(([k]) => !k.endsWith('-shm') && !k.endsWith('-wal')));
    expect(ignoreShm(after[0])).toEqual(ignoreShm(before[0]));
    expect(ignoreShm(after[1])).toEqual(ignoreShm(before[1]));
  });

  it('skips a subject whose evidence bundle was altered', () => {
    const head = fixture.head3;
    const dir = makeSourceState(fixture.base, [{ prNumber: 21, head }]);
    const ledger = new NightwatchLedgerStore(path.join(dir, 'nightwatch-ledger.sqlite'), { readOnly: true });
    const bundle = ledger.listAllEvidenceBundles()[0];
    ledger.close();
    fs.appendFileSync(bundle.reproTestPath, '// altered\n');
    const loaded = loadDriftSubjects({ receiptDirs: [dir] });
    expect(loaded.subjects).toHaveLength(0);
    expect(loaded.skipped[0].reason).toMatch(/evidence bundle failed integrity check/);
  });
});

describe('drift command: run', () => {
  const stateDir = tmp('drift-cmd-state-');
  const calls: string[] = [];
  const opts = (extra: { maxSteps?: number } = {}) => ({
    repo: stateDir,
    stateDir,
    receiptDirs: [fixture.sourceA, fixture.sourceB],
    upstreamUrl: fixture.upstreamGit,
    upstreamRef: 'main',
    fetch: localOnlyFetch(calls),
    ...extra,
  });

  it('with --max-steps 1 finishes every PR for the first upstream step only', async () => {
    const before = [snapshot(fixture.sourceA), snapshot(fixture.sourceB)];
    const res = await runDriftCommand(opts({ maxSteps: 1 }));
    expect(res.report.stepsProcessedThisRun).toBe(1);
    const log = readLog(stateDir);
    expect(log.map((l) => l.upstreamCommit)).toEqual([fixture.u1, fixture.u1]);
    expect(new Set(log.map((l) => l.prId))).toEqual(new Set(['owner/name#11', 'owner/name#13']));
    const byPr = Object.fromEntries(log.map((l) => [l.prId, l]));
    expect(byPr['owner/name#13'].outcome).toBe('conflict');
    expect(byPr['owner/name#11'].outcome).toBe('carried_forward');
    expect(byPr['owner/name#11'].executed).toBe(false);

    const md = fs.readFileSync(res.reportMarkdownPath, 'utf8');
    expect(md).toContain('unchanged since the original receipt');
    expect(md).toContain('Carried-forward steps ran nothing'.slice(0, 20));
    expect(md).toContain('ran nothing');
    expect(md).toContain('last real check was at the PR base');
    expect(md).toContain('Conflict files: `other.txt`');
    expect(md).toContain('Skipped subjects');
    expect(md).toContain('owner/name#12');
    expect(fs.existsSync(res.reportJsonPath)).toBe(true);

    const after = [snapshot(fixture.sourceA), snapshot(fixture.sourceB)];
    for (const [i, b] of before.entries()) {
      for (const [k, v] of Object.entries(b)) {
        if (k.endsWith('-shm') || k.endsWith('-wal')) continue;
        expect(after[i][k]).toBe(v);
      }
    }
    // Head commits came from the source mirror or the local upstream; never anything but local paths.
    expect(calls.length).toBeGreaterThan(0);
  });

  it('resumes after the cut-short run and processes the remaining step in upstream order', async () => {
    const res = await runDriftCommand(opts());
    expect(res.checked).toBe(2);
    expect(res.report.stepsProcessedThisRun).toBe(1);
    const log = readLog(stateDir);
    expect(log.map((l) => l.upstreamCommit)).toEqual([fixture.u1, fixture.u1, fixture.u2, fixture.u2]);
    const second = Object.fromEntries(log.slice(2).map((l) => [l.prId, l]));
    expect(second['owner/name#11'].outcome).toBe('obsolete');
    expect(second['owner/name#11'].executed).toBe(true);
    // PR 13's conflict still stands and nothing it touches moved, so it is carried forward without running.
    expect(second['owner/name#13'].outcome).toBe('carried_forward');
    expect(second['owner/name#13'].executed).toBe(false);

    const e13 = res.report.entries.find((e) => e.prId === 'owner/name#13')!;
    expect(e13.currentOutcome).toBe('conflict');
    expect(e13.changedAtCommit).toBe(fixture.u1);
    expect(e13.counts).toMatchObject({ total: 2, ran: 0, carriedForward: 1, notRun: 1 });
    const e11 = res.report.entries.find((e) => e.prId === 'owner/name#11')!;
    expect(e11.currentOutcome).toBe('obsolete');
    expect(e11.changedAtCommit).toBe(fixture.u2);
    expect(e11.lastRealCheckAtBase).toBe(false);
  });

  it('a further run is a no-op', async () => {
    const res = await runDriftCommand(opts());
    expect(res.checked).toBe(0);
    expect(readLog(stateDir)).toHaveLength(4);
  });

  it('refuses a state directory that is also a receipts directory', async () => {
    await expect(
      runDriftCommand({ ...opts(), stateDir: fixture.sourceA, receiptDirs: [fixture.sourceA] }),
    ).rejects.toThrow(/must differ/);
  });
});

describe('drift report wording', () => {
  const subject = {
    prId: 'owner/name#1',
    baseCommit: 'b'.repeat(40),
    headCommit: 'h'.repeat(40),
    evidenceKind: 'static_recheck' as EvidenceKind,
    sourceStateDir: 'src',
  };
  const rec = (over: Partial<DriftOutcomeRecord>): DriftOutcomeRecord => ({
    prId: subject.prId,
    prHead: subject.headCommit,
    baseCommit: subject.baseCommit,
    upstreamCommit: 'u'.repeat(40),
    outcome: 'carried_forward',
    evidenceKind: 'static_recheck',
    executed: false,
    claimsBehavioralReplay: false,
    reason: null,
    conflictFiles: [],
    carriedFromCommit: subject.baseCommit,
    carriedFromOutcome: null,
    detail: {},
    checkedAt: new Date().toISOString(),
    ...over,
  });

  it('renders a first-step carry as unchanged since the original receipt and names the base as last real check', () => {
    const entry = buildDriftEntry(subject, [rec({})]);
    expect(entry.currentOutcome).toBeNull();
    expect(entry.description).toContain('unchanged since the original receipt');
    expect(entry.lastRealCheckAtBase).toBe(true);
    expect(entry.changedAtCommit).toBeNull();
    const md = renderDriftReportMarkdown(
      buildDriftReport({
        upstreamRef: 'main',
        upstreamHead: 'u'.repeat(40),
        stepsProcessedThisRun: 1,
        subjects: [subject],
        recordsFor: () => [rec({})],
        skipped: [],
      }),
    );
    expect(md).toContain('ran nothing');
    expect(md).toContain('no upstream commit has been executed against');
    expect(md).toContain('no behavioral replay is claimed');
  });

  it('labels a static recheck as not a behavioral replay', () => {
    const entry = buildDriftEntry(subject, [
      rec({ outcome: 'still_valid', executed: true, carriedFromCommit: null }),
    ]);
    expect(entry.description).toContain('static recheck of frozen evidence, not a behavioral replay');
    expect(entry.claimsBehavioralReplay).toBe(false);
  });
});
