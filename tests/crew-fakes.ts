/**
 * Fake tools whose "world" (commits, PRs, call counts) lives in one JSON file, so it survives a killed process.
 * `BARRIER=<point>` makes the call at that point hang after writing `<dir>/at-barrier`.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { CrewTools } from '../src/crew/crew.js';
import type { Finding } from '../src/crew/roles/role.js';

export interface World {
  calls: Record<string, number>;
  commits: Record<string, string>;
  prs: Record<string, { pr: number; body: string; headCommit: string; ready: boolean }>;
}

export interface FakeOptions {
  /** Evidence check outcomes, one per Verifier run; the last repeats. */
  checks?: Array<'pass' | 'fail' | 'not_run' | 'not_reproduced_on_base'>;
  gate?: 'passed' | 'never_analysed';
  publicOutcome?: 'pass' | 'not_run';
  barrier?: string;
}

export const finding: Finding = {
  lane: 'repair',
  findingId: 'f-1',
  ruleId: 'rule-1',
  file: 'src/a.ts',
  symbol: 'a',
  title: 'fix a',
  evidenceKind: 'behavioural replay',
  provenance: 'sonarqube',
};

export function readWorld(dir: string): World {
  const file = path.join(dir, 'world.json');
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as World) : { calls: {}, commits: {}, prs: {} };
}

export function fakeTools(dir: string, options: FakeOptions = {}): CrewTools {
  const update = <T>(change: (world: World) => T): T => {
    const world = readWorld(dir);
    const result = change(world);
    fs.writeFileSync(path.join(dir, 'world.tmp'), JSON.stringify(world));
    fs.renameSync(path.join(dir, 'world.tmp'), path.join(dir, 'world.json'));
    return result;
  };
  const count = (name: string) => update((w) => (w.calls[name] = (w.calls[name] ?? 0) + 1));
  const hold = async (point: string) => {
    if (options.barrier !== point) return;
    fs.writeFileSync(path.join(dir, 'at-barrier'), point);
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  };

  return {
    scout: {
      async listFindings() {
        count('list');
        await hold('scout');
        return { repoBase: 'b'.repeat(40), findings: [finding] };
      },
      openPrLookup: async () => () => null,
    },
    fixer: {
      findCommit: async (jobId, attempt) => {
        const commit = readWorld(dir).commits[`${jobId}:${attempt}`];
        return commit ? { commit, worktree: dir } : null;
      },
      async repair({ jobId, attempt }) {
        count('tirion');
        await hold('fixer-before-commit');
        const commit = String(attempt).repeat(40);
        update((w) => (w.commits[`${jobId}:${attempt}`] = commit));
        await hold('fixer-after-commit');
        return { commit, worktree: dir, spendUsd: 0.25 };
      },
    },
    verifier: {
      checkout: async () => ({ dir, dispose: () => {} }),
      async checkEvidence() {
        const run = count('verify');
        await hold('verifier');
        const checks = options.checks ?? ['pass'];
        const outcome = checks[Math.min(run, checks.length) - 1]!;
        if (outcome === 'not_reproduced_on_base') return { run: { outcome: 'fail', reason: outcome }, detail: { verdict: outcome } };
        return { run: outcome === 'pass' ? { outcome } : { outcome, reason: 'still broken' }, detail: {} };
      },
      publicTests: async () =>
        options.publicOutcome === 'not_run'
          ? { outcome: 'not_run', reason: 'no public test files selected', files: [] }
          : { outcome: 'pass', files: ['src/a.test.ts'] },
      additiveTests: async () => ({ outcome: 'not_run', reason: 'none added' }),
      writeReceipt: async () => 'receipt-1',
    },
    publisher: {
      findPr: async (jobId) => readWorld(dir).prs[jobId] ?? null,
      recordReused: async () => {},
      async publish({ jobId, commit, body }) {
        await hold('publisher-before-push');
        count('push');
        const pr = update((w) => {
          if (!w.prs[jobId]) w.calls['create'] = (w.calls['create'] ?? 0) + 1;
          w.prs[jobId] = { pr: 7, body, headCommit: commit, ready: false };
          return 7;
        });
        await hold('publisher-after-push');
        return { pr };
      },
      updateBody: async (pr, body) =>
        update((w) => void Object.values(w.prs).forEach((p) => p.pr === pr && (p.body = body))),
      markReady: async (pr) => update((w) => void Object.values(w.prs).forEach((p) => p.pr === pr && (p.ready = true))),
      async gate() {
        count('gate');
        await hold('publisher-waiting');
        return options.gate === 'never_analysed' ? { status: 'unavailable', qualityGateStatus: 'NONE' } : { status: 'passed' };
      },
    },
  };
}
