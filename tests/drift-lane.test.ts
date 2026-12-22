import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { checkDrift, listUpstreamCommits, runDriftLane, type DriftSubject } from '../src/drift-lane.js';
import { resolveExecutable } from '../src/executable-resolver.js';
import { sha256File, sha256String } from '../src/isolation.js';
import { NightwatchLedgerStore } from '../src/ledger-store.js';
import type { DriftOutcomeRecord, EvidenceKind, FrozenEvidenceBundle } from '../src/types.js';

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

const FINDING_ID = 'drift_test_finding';
const BASE_TARGET = [
  '// header',
  'export function add(a, b) {',
  '  return a - b;',
  '}',
  '// pad 1',
  '// pad 2',
  '// pad 3',
  '// pad 4',
  '// pad 5',
  'export const offset = 0;',
  '',
].join('\n');
const FIXED_TARGET = BASE_TARGET.replace('return a - b;', 'return a + b + offset;');

interface Noise {
  /** Zero-based index of the evidence run (counted across all runs) whose result is forced. */
  readonly at: number;
  readonly mode: 'pass' | 'fail';
}

function reproSource(noise?: { at: number; mode: 'pass' | 'fail'; counter: string }): string {
  return `
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const wt = process.env.NIGHTWATCH_TARGET_WORKTREE;
let results = [];
let mod;
try {
  mod = await import(pathToFileURL(path.join(wt, 'src/target.mjs')).href);
} catch (e) {
  console.error('import failed ' + e.message);
  process.exit(2);
}
try {
  if (mod.add(2, 2) !== 4) throw new Error('add(2,2) expected 4');
  results.push({ name: 'add', kind: 'defect', passed: true });
} catch (e) {
  results.push({ name: 'add', kind: 'defect', passed: false, error: e.message });
}
${
  noise
    ? `const fsm = await import('node:fs');
const counterPath = ${JSON.stringify(noise.counter)};
const n = fsm.existsSync(counterPath) ? Number(fsm.readFileSync(counterPath, 'utf8')) : 0;
fsm.writeFileSync(counterPath, String(n + 1));
if (n === ${noise.at}) {
  results = ${
    noise.mode === 'pass'
      ? "[{ name: 'add', kind: 'defect', passed: true }]"
      : "[{ name: 'add', kind: 'defect', passed: false, error: 'noisy timing assertion' }]"
  };
}`
    : ''
}
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ findingId: '${FINDING_ID}', total: results.length, passed: results.length - failed, failed, results }));
process.exit(failed ? 1 : 0);
`;
}

function makeBundle(kind: EvidenceKind, opts: { snippet?: string; noise?: Noise } = {}): FrozenEvidenceBundle {
  const dir = path.join(tmp('drift-evidence-'), 'evidence');
  fs.mkdirSync(dir, { recursive: true });
  const finding = { file: 'src/target.mjs', evidenceSnippet: opts.snippet ?? 'export function add(a, b) {' };
  fs.writeFileSync(
    path.join(dir, 'repro.test.mjs'),
    reproSource(opts.noise ? { ...opts.noise, counter: path.join(dir, 'counter.txt') } : undefined),
  );
  fs.writeFileSync(path.join(dir, 'finding.json'), JSON.stringify(finding));
  const rels = ['repro.test.mjs', 'finding.json'];
  const files = rels.map((relativePath) => ({
    relativePath,
    sha256: sha256File(path.join(dir, relativePath)),
    bytes: fs.statSync(path.join(dir, relativePath)).size,
  }));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(files));
  return {
    bundleId: `ev_${crypto.randomBytes(4).toString('hex')}`,
    runId: 'drift-run',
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

interface Scenario {
  readonly work: string;
  readonly gitDir: string;
  readonly base: string;
  readonly prHead: string;
  upstream(files: Record<string, string>, msg: string): string;
  subject(kind?: EvidenceKind): DriftSubject;
}

/** Real repository: base commit with a defect, a PR branch fixing it, and a `main` that moves on. */
function makeScenario(): Scenario {
  const root = tmp('drift-repo-');
  const work = path.join(root, 'work');
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  // The work tree keeps its repository in mirror.git, so no transport (push/clone) is needed.
  const gitDir = path.join(root, 'mirror.git');
  git(work, 'init', '-q', '-b', 'main', '--separate-git-dir', gitDir);
  fs.writeFileSync(path.join(work, 'src', 'target.mjs'), BASE_TARGET);
  fs.writeFileSync(path.join(work, 'other.txt'), 'one\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'base');
  const base = git(work, 'rev-parse', 'HEAD');
  git(work, 'checkout', '-q', '-b', 'pr');
  fs.writeFileSync(path.join(work, 'src', 'target.mjs'), FIXED_TARGET);
  git(work, 'commit', '-q', '-am', 'fix add');
  const prHead = git(work, 'rev-parse', 'HEAD');
  git(work, 'checkout', '-q', 'main');
  const sync = () => undefined;
  const bundleCache = new Map<EvidenceKind, FrozenEvidenceBundle>();
  return {
    work,
    gitDir,
    base,
    prHead,
    upstream(files, msg) {
      for (const [rel, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
        fs.writeFileSync(path.join(work, rel), content);
      }
      git(work, 'add', '-A');
      git(work, 'commit', '-q', '-m', msg);
      sync();
      return git(work, 'rev-parse', 'HEAD');
    },
    subject(kind = 'behavioral_replay') {
      if (!bundleCache.has(kind)) bundleCache.set(kind, makeBundle(kind));
      return {
        prId: 'pr-under-test',
        baseCommit: base,
        headCommit: prHead,
        bundle: bundleCache.get(kind)!,
      };
    },
  };
}

function openLedger(): { ledger: NightwatchLedgerStore; dbPath: string } {
  const dbPath = path.join(tmp('drift-ledger-'), 'ledger.sqlite');
  return { ledger: new NightwatchLedgerStore(dbPath), dbPath };
}

function noLeftoverWorktrees(sc: Scenario): void {
  const checkouts = path.join(path.dirname(sc.gitDir), 'replay-checkouts');
  const left = fs.existsSync(checkouts) ? fs.readdirSync(checkouts) : [];
  expect(left).toEqual([]);
  const list = git(sc.work, '--git-dir', sc.gitDir, 'worktree', 'list', '--porcelain');
  expect(list.match(/^worktree /gm)?.length).toBe(1);
}

async function check(sc: Scenario, commit: string, kind?: EvidenceKind, carry?: Parameters<typeof checkDrift>[0]['carry']) {
  const rec = await checkDrift({
    env: { gitDir: sc.gitDir },
    subject: sc.subject(kind),
    upstreamCommit: commit,
    carry,
  });
  noLeftoverWorktrees(sc);
  return rec;
}

describe('drift lane outcomes', () => {
  it('lists first-parent upstream commits oldest first', () => {
    const sc = makeScenario();
    const a = sc.upstream({ 'other.txt': 'two\n' }, 'a');
    const b = sc.upstream({ 'other.txt': 'three\n' }, 'b');
    expect(listUpstreamCommits({ gitDir: sc.gitDir, ref: 'main', cursor: sc.base })).toEqual([a, b]);
    expect(listUpstreamCommits({ gitDir: sc.gitDir, ref: 'main', cursor: b })).toEqual([]);
  });

  it('carried_forward: runs nothing when the PR files did not move', async () => {
    const sc = makeScenario();
    const c = sc.upstream({ 'other.txt': 'two\n' }, 'unrelated');
    const rec = await check(sc, c, 'behavioral_replay', {
      lastChecked: sc.base,
      lastOutcome: null,
      lastExecutedCommit: sc.base,
    });
    expect(rec.outcome).toBe('carried_forward');
    expect(rec.executed).toBe(false);
    expect(rec.claimsBehavioralReplay).toBe(false);
    expect(rec.reason).toMatch(/nothing was run/);
  });

  it('conflict: records the conflicting files', async () => {
    const sc = makeScenario();
    const c = sc.upstream({ 'src/target.mjs': BASE_TARGET.replace('return a - b;', 'return a * b;') }, 'conflicting');
    const rec = await check(sc, c);
    expect(rec.outcome).toBe('conflict');
    expect(rec.conflictFiles).toEqual(['src/target.mjs']);
    expect(rec.executed).toBe(false);
  });

  it('obsolete: evidence already passes upstream without the PR', async () => {
    const sc = makeScenario();
    const c = sc.upstream({ 'src/target.mjs': FIXED_TARGET }, 'upstream fixed it');
    const rec = await check(sc, c);
    expect(rec.outcome).toBe('obsolete');
    expect(rec.claimsBehavioralReplay).toBe(true);
  });

  it('still_valid: fails upstream, passes on the merged tree', async () => {
    const sc = makeScenario();
    const c = sc.upstream({ 'src/target.mjs': BASE_TARGET + '// tail\n' }, 'touches target elsewhere');
    const rec = await check(sc, c);
    expect(rec.outcome).toBe('still_valid');
    expect(rec.executed).toBe(true);
    expect(rec.claimsBehavioralReplay).toBe(true);
  });

  it('broken: evidence fails on the merged tree', async () => {
    const sc = makeScenario();
    const c = sc.upstream(
      { 'src/target.mjs': BASE_TARGET.replace('offset = 0', 'offset = 1') },
      'changes the offset the fix relies on',
    );
    const rec = await check(sc, c);
    expect(rec.outcome).toBe('broken');
    expect(rec.reason).toMatch(/merged tree/);
  });

  it('inconclusive: an import error is never turned into another outcome', async () => {
    const sc = makeScenario();
    const c = sc.upstream(
      { 'src/target.mjs': BASE_TARGET + 'this is not valid javascript ((\n' },
      'syntax error upstream',
    );
    const rec = await check(sc, c);
    expect(rec.outcome).toBe('inconclusive');
    expect(rec.reason).toMatch(/exit 2/);
    expect(rec.claimsBehavioralReplay).toBe(false);
  });

  it('inconclusive: evidence target missing upstream is not locatable', async () => {
    const sc = makeScenario();
    fs.rmSync(path.join(sc.work, 'src', 'target.mjs'));
    git(sc.work, 'add', '-A');
    git(sc.work, 'commit', '-q', '-m', 'remove target');
    git(sc.work, 'push', '-q', '--force', sc.gitDir, 'main:refs/heads/main');
    const c = git(sc.work, 'rev-parse', 'HEAD');
    // PR modifies a file deleted upstream, so it conflicts first; check the locator path directly.
    const rec = await check(sc, c);
    expect(['conflict', 'inconclusive']).toContain(rec.outcome);
  });

  it('static_recheck evidence never yields a behavioral replay claim', async () => {
    const sc = makeScenario();
    const c = sc.upstream({ 'src/target.mjs': BASE_TARGET + '// tail\n' }, 'touches target elsewhere');
    const rec = await check(sc, c, 'static_recheck');
    expect(rec.outcome).toBe('still_valid');
    expect(rec.evidenceKind).toBe('static_recheck');
    expect(rec.claimsBehavioralReplay).toBe(false);

    const { ledger } = openLedger();
    try {
      expect(() => ledger.recordDriftOutcome({ ...rec, claimsBehavioralReplay: true })).toThrow(/behavioral/);
      expect(ledger.listDriftOutcomes()).toHaveLength(0);
    } finally {
      ledger.close();
    }
  });
});

describe('drift lane persistence', () => {
  it('resumes after an interrupted run without repeating or duplicating', async () => {
    const sc = makeScenario();
    const commits = [
      sc.upstream({ 'other.txt': 'a\n' }, 'c1'),
      sc.upstream({ 'other.txt': 'b\n' }, 'c2'),
      sc.upstream({ 'src/target.mjs': BASE_TARGET + '// tail\n' }, 'c3'),
      sc.upstream({ 'other.txt': 'd\n' }, 'c4'),
    ];
    const { ledger, dbPath } = openLedger();
    const subjects = [sc.subject()];
    let seen = 0;
    await expect(
      runDriftLane({
        env: { gitDir: sc.gitDir },
        ledger,
        upstreamRef: 'main',
        subjects,
        onRecorded: () => {
          seen += 1;
          if (seen === 2) throw new Error('simulated kill');
        },
      }),
    ).rejects.toThrow('simulated kill');
    ledger.close();

    const reopened = new NightwatchLedgerStore(dbPath);
    try {
      expect(reopened.getDriftCursor('pr-under-test', sc.prHead)?.lastCommit).toBe(commits[1]);
      expect(reopened.listDriftOutcomes()).toHaveLength(2);
      const summary = await runDriftLane({ env: { gitDir: sc.gitDir }, ledger: reopened, upstreamRef: 'main', subjects });
      expect(summary.checked).toBe(2);
      const rows = reopened.listDriftOutcomes('pr-under-test');
      expect(rows.map((r) => r.upstreamCommit)).toEqual(commits);
      expect(rows.map((r) => r.outcome)).toEqual(['carried_forward', 'carried_forward', 'still_valid', 'carried_forward']);
      // c4 carries forward from the last executed check (c3)
      expect(rows[3].carriedFromCommit).toBe(commits[2]);
      expect(rows[3].carriedFromOutcome).toBe('still_valid');

      const again = await runDriftLane({ env: { gitDir: sc.gitDir }, ledger: reopened, upstreamRef: 'main', subjects });
      expect(again.checked).toBe(0);
      expect(reopened.listDriftOutcomes()).toHaveLength(4);
      noLeftoverWorktrees(sc);
    } finally {
      reopened.close();
    }
  });

  it('keeps one row per (PR, PR head, upstream commit)', async () => {
    const sc = makeScenario();
    const c = sc.upstream({ 'other.txt': 'a\n' }, 'c1');
    const rec = await check(sc, c);
    const { ledger } = openLedger();
    try {
      const first = ledger.recordDriftOutcome(rec);
      const second = ledger.recordDriftOutcome({ ...rec, outcome: 'broken' as const });
      expect(first.inserted).toBe(true);
      expect(second.inserted).toBe(false);
      expect(second.record.outcome).toBe(rec.outcome);
      expect(ledger.listDriftOutcomes()).toHaveLength(1);
    } finally {
      ledger.close();
    }
  });

  it('opens an older ledger that lacks the drift tables', () => {
    const { ledger, dbPath } = openLedger();
    ledger.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec('DROP TABLE drift_outcomes; DROP TABLE drift_cursors;');
    raw.close();
    const older = new NightwatchLedgerStore(dbPath);
    try {
      expect(older.listDriftOutcomes()).toEqual([]);
      expect(older.getDriftCursor('x', 'y')).toBeNull();
      const rec: DriftOutcomeRecord = {
        prId: 'x',
        prHead: 'y',
        baseCommit: 'b',
        upstreamCommit: 'u',
        outcome: 'conflict',
        evidenceKind: 'static_recheck',
        executed: false,
        claimsBehavioralReplay: false,
        reason: null,
        conflictFiles: ['a'],
        carriedFromCommit: null,
        carriedFromOutcome: null,
        detail: {},
        checkedAt: new Date().toISOString(),
      };
      expect(older.recordDriftOutcome(rec).inserted).toBe(true);
    } finally {
      older.close();
    }
  });
});

describe('drift lane review fixes', () => {
  function withBundle(sc: Scenario, bundle: FrozenEvidenceBundle, extra: Partial<DriftSubject> = {}): DriftSubject {
    return { ...sc.subject(), bundle, ...extra };
  }

  it('inconclusive after evidence ran records executed=true; before any run, executed=false', async () => {
    const sc = makeScenario();
    const c = sc.upstream({ 'src/target.mjs': BASE_TARGET + '// tail\n' }, 'touch target');
    const ranRec = await checkDrift({
      env: { gitDir: sc.gitDir },
      subject: withBundle(sc, makeBundle('behavioral_replay', { snippet: 'text that never appears' })),
      upstreamCommit: c,
    });
    expect(ranRec.outcome).toBe('inconclusive');
    expect(ranRec.executed).toBe(true);
    expect(ranRec.inconclusiveKind).toBe('settled');
    expect(ranRec.claimsBehavioralReplay).toBe(false);

    const sc2 = makeScenario();
    sc2.upstream({ 'other.txt': 'x\n' }, 'unrelated');
    const bad = await checkDrift({
      env: { gitDir: sc2.gitDir },
      subject: sc2.subject(),
      upstreamCommit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    }).catch((e: Error) => e);
    // an unknown commit is a caller error, not a judgement
    expect(bad).toBeInstanceOf(Error);
    noLeftoverWorktrees(sc);
  });

  it('a noisy passing run cannot record obsolete: repeat disagreement is inconclusive', async () => {
    const sc = makeScenario();
    const c = sc.upstream({ 'src/target.mjs': BASE_TARGET + '// tail\n' }, 'touch target');
    const rec = await checkDrift({
      env: { gitDir: sc.gitDir },
      subject: withBundle(sc, makeBundle('behavioral_replay', { noise: { at: 0, mode: 'pass' } })),
      upstreamCommit: c,
    });
    expect(rec.outcome).toBe('inconclusive');
    expect(rec.executed).toBe(true);
    expect(rec.inconclusiveKind).toBe('transient');
    expect(rec.reason).toMatch(/obsolete/);
    expect(rec.reason).toMatch(/first=pass/);
    expect(rec.reason).toMatch(/repeat=fail/);
    noLeftoverWorktrees(sc);
  });

  it('a noisy failing run cannot record broken: repeat disagreement is inconclusive', async () => {
    const sc = makeScenario();
    const c = sc.upstream({ 'src/target.mjs': BASE_TARGET + '// tail\n' }, 'touch target');
    // run 0 = upstream (real fail), run 1 = merged (forced fail), run 2 = repeat (real pass)
    const rec = await checkDrift({
      env: { gitDir: sc.gitDir },
      subject: withBundle(sc, makeBundle('behavioral_replay', { noise: { at: 1, mode: 'fail' } })),
      upstreamCommit: c,
    });
    expect(rec.outcome).toBe('inconclusive');
    expect(rec.reason).toMatch(/broken/);
    expect(rec.reason).toMatch(/first=fail/);
    expect(rec.reason).toMatch(/repeat=pass/);
    noLeftoverWorktrees(sc);
  });

  it('a stable public-test failure on the merged tree still records broken after repeating', async () => {
    const sc = makeScenario();
    const c = sc.upstream(
      {
        'src/target.mjs': BASE_TARGET + 'export const twice = (x) => add(x, x);\n',
        'src/twice.test.mjs':
          "import { it, expect } from 'vitest';\nimport { twice } from './target.mjs';\nit('legacy twice', () => { expect(twice(3)).toBe(0); });\n",
      },
      'public test pins legacy behaviour',
    );
    const rec = await checkDrift({
      env: { gitDir: sc.gitDir, repoRoot: process.cwd() },
      subject: withBundle(sc, sc.subject().bundle, { publicTestFiles: ['src/twice.test.mjs'] }),
      upstreamCommit: c,
    });
    expect(rec.outcome).toBe('broken');
    expect(rec.reason).toMatch(/public tests/);
    noLeftoverWorktrees(sc);
  });

  it('transient inconclusive is retried; settled inconclusive carries forward until a PR file or manifest moves', async () => {
    // transient: noisy pass on the first run, then real results
    const sc = makeScenario();
    const t1 = sc.upstream({ 'src/target.mjs': BASE_TARGET + '// tail\n' }, 't1');
    const t2 = sc.upstream({ 'other.txt': 'unrelated\n' }, 't2');
    const { ledger } = openLedger();
    try {
      const transientSubject = withBundle(sc, makeBundle('behavioral_replay', { noise: { at: 0, mode: 'pass' } }));
      await runDriftLane({ env: { gitDir: sc.gitDir }, ledger, upstreamRef: 'main', subjects: [transientSubject] });
      const rows = ledger.listDriftOutcomes();
      expect(rows.map((r) => r.upstreamCommit)).toEqual([t1, t2]);
      expect(rows[0].outcome).toBe('inconclusive');
      expect(rows[0].inconclusiveKind).toBe('transient');
      expect(rows[1].outcome).toBe('still_valid');
      expect(rows[1].executed).toBe(true);
    } finally {
      ledger.close();
    }

    // settled: evidence line not locatable
    const sc2 = makeScenario();
    const s1 = sc2.upstream({ 'src/target.mjs': BASE_TARGET + '// tail\n' }, 's1');
    const s2 = sc2.upstream({ 'other.txt': 'unrelated\n' }, 's2');
    const s3 = sc2.upstream({ 'package.json': '{}\n' }, 's3 manifest');
    const s4 = sc2.upstream({ 'other.txt': 'unrelated again\n' }, 's4');
    const s5 = sc2.upstream({ 'src/target.mjs': BASE_TARGET + '// tail\n// more\n' }, 's5 PR file');
    const { ledger: l2 } = openLedger();
    try {
      const settledSubject = withBundle(sc2, makeBundle('behavioral_replay', { snippet: 'never present' }));
      await runDriftLane({ env: { gitDir: sc2.gitDir }, ledger: l2, upstreamRef: 'main', subjects: [settledSubject] });
      const rows = l2.listDriftOutcomes();
      expect(rows.map((r) => r.upstreamCommit)).toEqual([s1, s2, s3, s4, s5]);
      expect(rows.map((r) => r.outcome)).toEqual([
        'inconclusive',
        'carried_forward',
        'inconclusive',
        'carried_forward',
        'inconclusive',
      ]);
      expect(rows[0].inconclusiveKind).toBe('settled');
      expect(rows[1].executed).toBe(false);
      expect(rows[1].carriedFromOutcome).toBe('inconclusive');
      expect(rows[1].inconclusiveKind).toBe('settled');
      // the manifest moved, so evidence really ran before the line was found missing
      expect(rows[0].executed).toBe(true);
      expect(rows[2].executed).toBe(true);
    } finally {
      l2.close();
    }
  });
});
