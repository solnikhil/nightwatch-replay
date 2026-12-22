import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { publicTestFilesFor } from '../src/drift-command.js';
import { changedFilesCacheSize, checkDrift, type DriftSubject } from '../src/drift-lane.js';
import { buildDriftEntry, renderDriftReportMarkdown, buildDriftReport } from '../src/drift-report.js';
import { resolveExecutable } from '../src/executable-resolver.js';
import { sha256File, sha256String } from '../src/isolation.js';
import type { EvidenceKind, FrozenEvidenceBundle } from '../src/types.js';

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

const pad = (label: string, n = 5): string[] => Array.from({ length: n }, (_, i) => `// ${label} ${i + 1}`);

interface Finding {
  readonly ruleId: string;
  readonly file: string;
  readonly symbol: string;
  readonly line: number;
  readonly targetTestFile?: string;
}

function makeBundle(kind: EvidenceKind, finding: Finding, coverage: string[] = []): FrozenEvidenceBundle {
  const dir = path.join(tmp('verdict-evidence-'), 'evidence');
  fs.mkdirSync(dir, { recursive: true });
  // The frozen script is a text search tied to the base commit; these tests prove it is never executed.
  fs.writeFileSync(path.join(dir, 'repro.test.mjs'), "console.log('frozen text search must not run'); process.exit(7);\n");
  fs.writeFileSync(
    path.join(dir, 'finding.json'),
    JSON.stringify({
      selectedFinding: { findingId: 'f1', sonarLines: [finding.line], ...finding },
      publicTestCoverage: coverage.map((testFile) => ({ testFile })),
    }),
  );
  const files = ['repro.test.mjs', 'finding.json'].map((relativePath) => ({
    relativePath,
    sha256: sha256File(path.join(dir, relativePath)),
    bytes: fs.statSync(path.join(dir, relativePath)).size,
  }));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(files));
  return {
    bundleId: 'ev_verdicts',
    runId: 'run',
    findingId: 'f1',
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

interface Repo {
  readonly work: string;
  readonly gitDir: string;
  readonly base: string;
  readonly prHead: string;
  upstream(files: Record<string, string>, msg: string): string;
}

/** A base commit, a PR branch that edits `prFiles`, and a `main` that keeps moving. */
function makeRepo(baseFiles: Record<string, string>, prFiles: Record<string, string>): Repo {
  const root = tmp('verdict-repo-');
  const work = path.join(root, 'work');
  fs.mkdirSync(work, { recursive: true });
  const gitDir = path.join(root, 'mirror.git');
  git(work, 'init', '-q', '-b', 'main', '--separate-git-dir', gitDir);
  const write = (files: Record<string, string>) => {
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
      fs.writeFileSync(path.join(work, rel), content);
    }
  };
  write(baseFiles);
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'base');
  const base = git(work, 'rev-parse', 'HEAD');
  git(work, 'checkout', '-q', '-b', 'pr');
  write(prFiles);
  git(work, 'commit', '-q', '-am', 'pr');
  const prHead = git(work, 'rev-parse', 'HEAD');
  git(work, 'checkout', '-q', 'main');
  return {
    work,
    gitDir,
    base,
    prHead,
    upstream(files, msg) {
      write(files);
      git(work, 'add', '-A');
      git(work, 'commit', '-q', '-m', msg);
      return git(work, 'rev-parse', 'HEAD');
    },
  };
}

function subjectFor(repo: Repo, bundle: FrozenEvidenceBundle, publicTestFiles?: string[]): DriftSubject {
  return { prId: 'pr#1', baseCommit: repo.base, headCommit: repo.prHead, bundle, publicTestFiles };
}

function noLeftoverWorktrees(repo: Repo): void {
  const checkouts = path.join(path.dirname(repo.gitDir), 'replay-checkouts');
  expect(fs.existsSync(checkouts) ? fs.readdirSync(checkouts) : []).toEqual([]);
}

const run = (repo: Repo, subject: DriftSubject, commit: string) =>
  checkDrift({ env: { gitDir: repo.gitDir, repoRoot: process.cwd(), timeoutMs: 60_000 }, subject, upstreamCommit: commit });

// ---------------------------------------------------------------------------
// Static findings: judged by the PR's own hunks, never by replaying frozen text searches
// ---------------------------------------------------------------------------

const PARSE_BASE = ['export function parse(v: string) {', '  return parseInt(v);', '}', ...pad('keep', 8), 'export const tail = 1;', ''].join('\n');
const PARSE_PR = PARSE_BASE.replace('parseInt(v)', 'parseInt(v, 10)');
const PARSE_FINDING: Finding = { ruleId: 'typescript:S7773', file: 'src/lib/parse.ts', symbol: 'parse', line: 2 };

describe('static findings are judged by text comparison of the PR hunks', () => {
  it('flagged line moved down by new code above it: still_valid, nothing executed', async () => {
    const repo = makeRepo({ 'src/lib/parse.ts': PARSE_BASE }, { 'src/lib/parse.ts': PARSE_PR });
    const moved = [...pad('new code', 30), PARSE_BASE].join('\n');
    const c = repo.upstream({ 'src/lib/parse.ts': moved }, 'new code above');
    const rec = await run(repo, subjectFor(repo, makeBundle('static_recheck', PARSE_FINDING)), c);
    expect(rec.outcome).toBe('still_valid');
    expect(rec.executed).toBe(false);
    expect(rec.claimsBehavioralReplay).toBe(false);
    expect(rec.reason).toBe(
      'the flagged code is still upstream and the merge still replaces it (text comparison, nothing was executed)',
    );
    expect(rec.detail.method).toBe('text_comparison');
    noLeftoverWorktrees(repo);
  });

  it('same literal added elsewhere in the file: the PR fix is still judged intact', async () => {
    const base = ['export function trim(v: string) {', "  return v.replace(/\\d+$/, '');", '}', ...pad('keep', 8), 'export const tail = 1;', ''].join('\n');
    const pr = base.replace("/\\d+$/, ''", "/\\d+$/u, ''");
    const repo = makeRepo({ 'src/lib/params.ts': base }, { 'src/lib/params.ts': pr });
    const more = `${base}export function other(v: string) {\n  return v.replace(/\\d+$/, '');\n}\n`;
    const c = repo.upstream({ 'src/lib/params.ts': more }, 'same literal elsewhere');
    const finding: Finding = { ruleId: 'typescript:S5852', file: 'src/lib/params.ts', symbol: 'trim', line: 2 };
    const rec = await run(repo, subjectFor(repo, makeBundle('static_recheck', finding)), c);
    expect(rec.outcome).toBe('still_valid');
    expect(rec.executed).toBe(false);
  });

  it('flagged line rewritten upstream: inconclusive and settled, never obsolete or broken', async () => {
    const repo = makeRepo({ 'src/lib/parse.ts': PARSE_BASE }, { 'src/lib/parse.ts': PARSE_PR });
    // upstream lands the very same change, so the merge is clean but the flagged line is gone
    const c = repo.upstream({ 'src/lib/parse.ts': PARSE_PR }, 'upstream changed it');
    const rec = await run(repo, subjectFor(repo, makeBundle('static_recheck', PARSE_FINDING)), c);
    expect(rec.outcome).toBe('inconclusive');
    expect(rec.inconclusiveKind).toBe('settled');
    expect(rec.executed).toBe(false);
    expect(rec.reason).toContain('the flagged code changed upstream; a person should check whether this PR is still needed');
  });

  it('is not fooled by a frozen evidence script that would pass or fail', async () => {
    const repo = makeRepo({ 'src/lib/parse.ts': PARSE_BASE }, { 'src/lib/parse.ts': PARSE_PR });
    const c = repo.upstream({ 'src/lib/parse.ts': `${PARSE_BASE}// more\n` }, 'append');
    const rec = await run(repo, subjectFor(repo, makeBundle('static_recheck', PARSE_FINDING)), c);
    // the frozen script exits 7 if it is ever run
    expect(rec.outcome).toBe('still_valid');
  });
});

// ---------------------------------------------------------------------------
// S8786: the real function is timed on the upstream and merged trees
// ---------------------------------------------------------------------------

function s8786Source(opts: { ok: string; guard?: string; helper: string }): string {
  return [
    'export function check(s: string): boolean {',
    `  const ok = () => ${opts.ok};`,
    ...pad('spacer'),
    `  return ${opts.guard ?? ''}helper(s) && ok();`,
    '}',
    ...pad('spacer two'),
    'function helper(s: string): boolean {',
    `  return ${opts.helper};`,
    '}',
    '',
  ].join('\n');
}
const SLOW = '/^(a+)+$/.test(s)';
const LINEAR = '/^a+$/.test(s)';
const S8786_BASE = s8786Source({ ok: SLOW, helper: 's.length >= 0' });
const S8786_PR = s8786Source({ ok: LINEAR, helper: 's.length >= 0' });
const S8786_FINDING: Finding = { ruleId: 'typescript:S8786', file: 'src/lib/check.ts', symbol: 'check', line: 2 };

describe('S8786 findings use the real-function benchmark', () => {
  it('upstream slow, merged linear: still_valid by function_benchmark', async () => {
    const repo = makeRepo({ 'src/lib/check.ts': S8786_BASE }, { 'src/lib/check.ts': S8786_PR });
    const c = repo.upstream({ 'src/lib/check.ts': `${S8786_BASE}export const tail = 1;\n` }, 'unrelated addition');
    const rec = await run(repo, subjectFor(repo, makeBundle('static_recheck', S8786_FINDING)), c);
    expect(rec.outcome).toBe('still_valid');
    expect(rec.detail.method).toBe('function_benchmark');
    expect(rec.executed).toBe(true);
    expect(rec.claimsBehavioralReplay).toBe(false);
    expect(rec.reason).toMatch(/not claimed to be a behavioral replay/);
    noLeftoverWorktrees(repo);
  }, 120_000);

  it('upstream really made it linear: obsolete, whatever label the receipt has', async () => {
    const repo = makeRepo({ 'src/lib/check.ts': S8786_BASE }, { 'src/lib/check.ts': S8786_PR });
    const upstreamFixed = s8786Source({ ok: SLOW, guard: '/^a*$/.test(s) && ', helper: 's.length >= 0' });
    const c = repo.upstream({ 'src/lib/check.ts': upstreamFixed }, 'upstream short-circuits');
    const rec = await run(repo, subjectFor(repo, makeBundle('behavioral_replay', S8786_FINDING)), c);
    expect(rec.outcome).toBe('obsolete');
    expect(rec.detail.method).toBe('function_benchmark');
    expect(rec.claimsBehavioralReplay).toBe(false);
    noLeftoverWorktrees(repo);
  }, 120_000);

  it('still slow on the merged tree: broken, confirmed by a repeat', async () => {
    const repo = makeRepo({ 'src/lib/check.ts': S8786_BASE }, { 'src/lib/check.ts': S8786_PR });
    const slowHelper = s8786Source({ ok: SLOW, helper: SLOW });
    const c = repo.upstream({ 'src/lib/check.ts': slowHelper }, 'helper becomes slow');
    const rec = await run(repo, subjectFor(repo, makeBundle('static_recheck', S8786_FINDING)), c);
    expect(rec.outcome).toBe('broken');
    expect(rec.detail.method).toBe('function_benchmark');
    expect(rec.executed).toBe(true);
    noLeftoverWorktrees(repo);
  }, 120_000);

  it('cannot run standalone: falls back to text comparison', async () => {
    const make = (ok: string) =>
      ['export function check(n: number): boolean {', `  const ok = ${ok};`, ...pad('spacer'), '  return ok;', '}', 'export const tail = 1;', ''].join('\n');
    const base = make('/^(a+)+$/.test(String(n))');
    const pr = make('/^a+$/.test(String(n))');
    const repo = makeRepo({ 'src/lib/check.ts': base }, { 'src/lib/check.ts': pr });
    const c = repo.upstream({ 'src/lib/check.ts': `${base}// more\n` }, 'append');
    const rec = await run(repo, subjectFor(repo, makeBundle('static_recheck', S8786_FINDING)), c);
    expect(rec.outcome).toBe('still_valid');
    expect(rec.detail.method).toBe('text_comparison');
    expect(rec.executed).toBe(false);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Public tests
// ---------------------------------------------------------------------------

const ADD_BASE = ['export function add(a, b) {', '  return a - b;', '}', ...pad('keep', 8), 'export const tail = 1;', ''].join('\n');
const ADD_PR = ADD_BASE.replace('a - b', 'a + b');
const ADD_FINDING: Finding = { ruleId: 'typescript:S2871', file: 'src/add.mjs', symbol: 'add', line: 2 };

describe('public tests', () => {
  it('a clean merge that breaks a public test is broken (method public_tests), for a static receipt', async () => {
    const repo = makeRepo({ 'src/add.mjs': ADD_BASE }, { 'src/add.mjs': ADD_PR });
    const c = repo.upstream(
      {
        'src/add.test.mjs':
          "import { it, expect } from 'vitest';\nimport { add } from './add.mjs';\nit('legacy add', () => { expect(add(3, 1)).toBe(2); });\n",
      },
      'upstream pins legacy behaviour',
    );
    const rec = await run(repo, subjectFor(repo, makeBundle('static_recheck', ADD_FINDING), ['src/add.test.mjs']), c);
    expect(rec.outcome).toBe('broken');
    expect(rec.detail.method).toBe('public_tests');
    expect(rec.detail.publicTestFilesRan).toEqual(['src/add.test.mjs']);
    noLeftoverWorktrees(repo);
  }, 120_000);

  it('test files missing upstream are ignored and recorded as not run', async () => {
    const repo = makeRepo({ 'src/add.mjs': ADD_BASE }, { 'src/add.mjs': ADD_PR });
    const c = repo.upstream({ 'src/add.mjs': `${ADD_BASE}// more\n` }, 'append');
    const rec = await run(repo, subjectFor(repo, makeBundle('static_recheck', ADD_FINDING), ['src/gone.test.mjs']), c);
    expect(rec.outcome).toBe('still_valid');
    expect(rec.detail.publicTestsRan).toBe(false);
    expect(rec.detail.publicTestFilesRan).toEqual([]);
    expect(rec.detail.publicTestFilesSkipped).toEqual(['src/gone.test.mjs']);
    expect(rec.executed).toBe(false);

    const entry = buildDriftEntry(
      { prId: 'pr#1', baseCommit: repo.base, headCommit: repo.prHead, evidenceKind: 'static_recheck', sourceStateDir: 'x' },
      [rec],
    );
    expect(entry.method).toBe('text_comparison');
    expect(entry.counts).toMatchObject({ ran: 0, textComparisonOnly: 1, carriedForward: 0 });
    const md = renderDriftReportMarkdown(
      buildDriftReport({
        upstreamRef: 'main',
        upstreamHead: c,
        stepsProcessedThisRun: 1,
        subjects: [{ prId: 'pr#1', baseCommit: repo.base, headCommit: repo.prHead, evidenceKind: 'static_recheck', sourceStateDir: 'x' }],
        recordsFor: () => [rec],
        skipped: [],
      }),
    );
    expect(md).toContain('No public tests ran');
    expect(md).toContain('Method: text_comparison');
    expect(md).toContain('Text comparison only (nothing executed): 1');
  });

  it('the drift command takes public test files from the finding and its test mapping', () => {
    const bundle = makeBundle('static_recheck', { ...ADD_FINDING, targetTestFile: 'src/a.test.ts' }, ['src/a.test.ts', 'src/b.test.ts']);
    expect(publicTestFilesFor(bundle)).toEqual(['src/a.test.ts', 'src/b.test.ts']);
  });
});

// ---------------------------------------------------------------------------
// Benchmark control, text-plus-tests wording, shared changed-file cache
// ---------------------------------------------------------------------------

describe('benchmark base control', () => {
  it('base function not slow under the probe: falls back to text comparison and says why', async () => {
    const baseLinear = s8786Source({ ok: LINEAR, helper: 's.length >= 0' });
    const repo = makeRepo({ 'src/lib/check.ts': baseLinear }, { 'src/lib/check.ts': baseLinear.replace('s.length >= 0', 's.length > -1') });
    const c = repo.upstream({ 'src/lib/check.ts': `// header\n${baseLinear}` }, 'prepend');
    const rec = await run(repo, subjectFor(repo, makeBundle('static_recheck', S8786_FINDING)), c);
    expect(rec.detail.method).toBe('text_comparison');
    expect(rec.outcome).not.toBe('obsolete');
    expect(rec.executed).toBe(false);
    expect(rec.reason).toMatch(/benchmark control failed/);
    expect(rec.reason).toMatch(/fell back to text comparison/);
    noLeftoverWorktrees(repo);
  }, 120_000);
});

describe('text comparison followed by public tests', () => {
  it('reason and executed flag agree and name the text part and the tests part', async () => {
    const repo = makeRepo({ 'src/lib/parse.ts': PARSE_BASE }, { 'src/lib/parse.ts': PARSE_PR });
    const c = repo.upstream(
      {
        'src/lib/parse.ts': `${PARSE_BASE}// more\n`,
        'src/lib/ok.test.mjs': "import { it, expect } from 'vitest';\nit('ok', () => { expect(1).toBe(1); });\n",
      },
      'append and add a passing test',
    );
    const rec = await run(repo, subjectFor(repo, makeBundle('static_recheck', PARSE_FINDING), ['src/lib/ok.test.mjs']), c);
    expect(rec.outcome).toBe('still_valid');
    expect(rec.executed).toBe(true);
    expect(rec.reason).not.toMatch(/nothing was executed\)/);
    expect(rec.reason).toMatch(/text comparison only and executed nothing/);
    expect(rec.reason).toMatch(/ran the public tests/);
    expect(rec.detail.textPart).toBe('verdict');
    expect(rec.detail.testsPart).toBe('public_tests_ran');
  }, 120_000);
});

describe('shared changed-file cache', () => {
  it('computes an upstream step once for several PRs', async () => {
    const repo = makeRepo({ 'src/lib/parse.ts': PARSE_BASE }, { 'src/lib/parse.ts': PARSE_PR });
    const c = repo.upstream({ 'src/lib/parse.ts': `${PARSE_BASE}// more\n` }, 'append');
    const bundle = makeBundle('static_recheck', PARSE_FINDING);
    await run(repo, { ...subjectFor(repo, bundle), prId: 'pr#1' }, c);
    const after1 = changedFilesCacheSize();
    await run(repo, { ...subjectFor(repo, bundle), prId: 'pr#2' }, c);
    expect(changedFilesCacheSize()).toBe(after1);
    expect(after1).toBeGreaterThan(0);
  }, 120_000);
});
