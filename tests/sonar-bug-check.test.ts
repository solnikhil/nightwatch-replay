import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildRepairPrompt } from '../src/tirion-runner.js';
import { captureBugTarget, type BugRule } from '../src/sonar-bug-target.js';
import { compareCompilerObservations, observeCompiler } from '../src/sonar-compiler.js';
import { rankAllSonarIssues } from '../src/sonar-scout.js';
import type { AnalysisResult, SonarRawIssue, StaticFinding } from '../src/types.js';

const file = 'src/tasks.ts';
const config = '{"compilerOptions":{"strict":true,"target":"ES2022","types":[],"skipLibCheck":true},"include":["src"]}';
let root: string;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-sonar-bugs-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'tsconfig.json'), config);
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
// These compiler checks are synchronous. Yielding lets Vitest's worker answer before its 60 s limit.
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

function fixture(ruleId: BugRule, source: string, line: number) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const f = { ruleId, file, findingId: 'bug', symbol: 'work', title: 'fix bug', line,
    evidenceSnippet: source, bugTarget: captureBugTarget(sf, ruleId, line) } as StaticFinding;
  expect(f.bugTarget).toBeDefined();
  return f;
}

function observe(finding: StaticFinding, source: string, base = false) {
  fs.writeFileSync(path.join(root, finding.file), source);
  return observeCompiler(root, finding, base, []);
}

const promise = 'typescript:S9383';
const sample = (statement: string, name = 'work') => `
async function send() { return 1; }
function report(err: unknown) { console.log(err); }
export async function ${name}() {
  ${statement}
}
`;
const baseline = sample('send();');

describe('S9383 compiler evidence', () => {
  it('proves a floating typed promise on the base and an await on moved lines', () => {
    const f = fixture(promise, baseline, 5);
    const base = observe(f, baseline, true);
    const head = observe(f, '\n\n' + sample('await (send());'));
    expect(base.check.status).toBe('defect');
    expect(base.types).toContain('project types loaded');
    expect(head.check).toMatchObject({ status: 'fixed', rejectionBehavior: expect.stringContaining('throws') });
    expect(compareCompilerObservations(base, head)).toEqual({ outcome: 'pass' });
  });

  it.each([
    ['return send();', 'passed back to the caller'],
    ['send().catch(report);', 'terminal handler `report`'],
    ['send().catch(console.error);', 'terminal handler `console.error`'],
    ['send().catch(err => report(err));', 'terminal handler'],
    ['send().then(value => value, err => { report(err); });', 'terminal handler'],
    ['send().catch(() => -1);', 'terminal handler'],
  ])('accepts %s', (statement, detail) => {
    const head = observe(fixture(promise, baseline, 5), sample(statement));
    expect(head.check).toMatchObject({ status: 'fixed', rejectionBehavior: expect.stringContaining(detail) });
  });

  it.each([
    'void send();', 'void send().catch(report);', 'send().catch(() => {});', 'await send().catch(() => {});',
    'send().catch(() => { return; });', 'send().catch(err => { throw err; });', 'send().catch(err => Promise.reject(err));',
    'send().catch(err => { report(err); throw err; });',
    'send().then(value => value);', 'send().catch(report).then(value => value);',
    '// await send();', '// NOSONAR\n  send();', 'report(1);', 'send(); send().catch(report);',
  ])('rejects %s', (statement) => {
    expect(observe(fixture(promise, baseline, 5), sample(statement)).check.status).not.toBe('fixed');
  });

  it('checks a constructed promise and a promise-valued expression', () => {
    for (const expression of ['new Promise(resolve => resolve(1))', 'pending']) {
      const source = `const pending = Promise.resolve(1);\nexport async function work() {\n  ${expression};\n}`;
      const target = fixture(promise, source, 3);
      expect(observe(target, source, true).check.status).toBe('defect');
      expect(observe(target, source.replace(`  ${expression}`, `  await ${expression}`)).check.status).toBe('fixed');
    }
  });

  it('anchors a line-only finding to the nested callback, not its enclosing call', () => {
    const source = `async function send() {}\ndeclare function queue(fn: () => void): void;\nqueue(() => {\n  send();\n});`;
    const f = fixture(promise, source, 4);
    expect(f.bugTarget?.scope).toEqual(['queue callback 0']);
    expect(observe(f, source, true).check.status).toBe('defect');
  });

  it('does not match another function or a contextually discarded callback return', () => {
    const f = fixture(promise, baseline, 5);
    expect(observe(f, sample('await send();', 'someoneElse')).check.status).toBe('rejected');
    const source = 'async function send() {}\nconst work: () => void = () => {\n  send();\n};';
    const callback = fixture(promise, source, 3);
    expect(observe(callback, source.replace('  send();', '  return send();')).check.reason).toContain('discards its return');
  });

  it('does not treat a handled base as a defect, marks missing types, and flags timing-sensitive awaits', () => {
    const f = fixture(promise, baseline, 5);
    expect(observe(f, sample('send().catch(report);'), true).check.status).toBe('fixed');
    expect(observe(f, baseline.replace('async function send() { return 1; }', 'declare const send: any;'), true).check.status).toBe('not_run');
    for (const name of ['GET', 'useTasks', 'TaskList']) {
      const base = fixture(promise, sample('send();', name), 5);
      expect(observe(base, sample('await send();', name)).check.timingReview).toContain('Human review');
    }
    fs.rmSync(path.join(root, 'tsconfig.json'));
    try {
      const standalone = observe(f, baseline, true);
      expect(standalone.check.status).toBe('defect');
      expect(standalone.types).toContain('project types not loaded');
    } finally {
      fs.writeFileSync(path.join(root, 'tsconfig.json'), config);
    }
  });

  it('catches new diagnostics in changed files, including extra instances, and new suppressions', () => {
    const target = fixture(promise, baseline, 5);
    const other = 'src/extra.ts';
    const second = path.join(root, other);
    fs.writeFileSync(path.join(root, file), baseline);
    fs.writeFileSync(second, 'export const bad: number = "old";');
    try {
      const base = observeCompiler(root, target, true, [other]);
      fs.writeFileSync(path.join(root, file), sample('await send();'));
      fs.writeFileSync(second, '\n\nexport const bad: number = "old";');
      expect(compareCompilerObservations(base, observeCompiler(root, target, false, [other])).outcome).toBe('pass');
      fs.appendFileSync(second, '\nexport const another: number = "new";');
      expect(compareCompilerObservations(base, observeCompiler(root, target, false, [other])).reason).toContain('src/extra.ts: TS2322');
      fs.writeFileSync(second, '// NOSONAR\nexport const bad: number = "old";');
      expect(compareCompilerObservations(base, observeCompiler(root, target, false, [other])).reason).toContain('suppression');
      fs.writeFileSync(path.join(root, 'tsconfig.json'), '{"compilerOptions":{"madeUpOption":true}}');
      expect(compareCompilerObservations(base, observeCompiler(root, target, false, [other]))).toMatchObject({ outcome: 'not_run', reason: expect.stringContaining('madeUpOption') });
    } finally {
      fs.rmSync(second);
      fs.writeFileSync(path.join(root, 'tsconfig.json'), config);
    }
  });
});

it.each([
  ['typescript:S7727', 'declare function convert(value: number, offset?: number): number;',
    'return [1, 2].map(convert);', 'return [1, 2].map(value => convert(value));', 'return [1, 2].map((value, index) => convert(value, index));'],
  ['typescript:S3923', '', 'return flag ? "same" : "same";', 'return "same";', 'return "different";'],
  ['typescript:S6638', '', 'return "always" || String(flag);', 'return "always";', 'return "still truthy" || String(flag);'],
] as const)('checks the anchored %s repair and rejects an unrelated replacement', (rule, prelude, defect, fix, wrong) => {
  const body = (statement: string) => `${prelude}\nexport function work(flag: boolean) {\n  ${statement}\n}`;
  const original = body(defect);
  const finding = fixture(rule, original, 3);
  expect(observe(finding, original, true).check.status).toBe('defect');
  expect(observe(finding, '\n' + body(fix)).check.status).toBe('fixed');
  expect(observe(finding, body(wrong)).check.status).toBe('rejected');
  expect(observe(finding, body('// deleted')).check.status).toBe('rejected');
});

it('ranks supported bugs above style, preserves exclusions, and supplies the Fixer with frozen context', () => {
  const issue = (name: string, file: string, rule = promise, type = 'BUG', line = 5): SonarRawIssue => ({
    key: name, rule, type, component: `fixture:${file}`, project: 'fixture', line, message: name, severity: 'MAJOR', status: 'OPEN',
  });
  for (const name of ['tasks.ts', 'tasks.test.ts', 'auth.ts', 'tasks.js', 'tasks.generated.ts']) {
    fs.writeFileSync(path.join(root, 'src', name), baseline);
  }
  fs.writeFileSync(path.join(root, 'src', 'style.ts'), 'export const parse = (n: string) => parseInt(n);');
  fs.writeFileSync(path.join(root, 'src', 'style.test.ts'), '');
  const report = rankAllSonarIssues({ repoRoot: root, hostUrl: 'https://sonar.invalid', projectKey: 'fixture', branch: 'main', analyzedBranchSha: null,
    rawIssues: [issue('style', 'src/style.ts', 'typescript:S7773', 'CODE_SMELL', 1), issue('promise', file),
      issue('test', 'src/tasks.test.ts'), issue('generated', 'src/tasks.generated.ts'), issue('sensitive', 'src/auth.ts'),
      issue('security', file, promise, 'VULNERABILITY'), issue('wrong extension', 'src/tasks.js'), issue('JS rule', file, 'javascript:S9383')],
  });
  expect(report.eligibleCandidates.map((c) => c.finding.ruleId)).toEqual([promise, 'typescript:S7773']);
  expect(report.rankedIssues.find((i) => i.key === 'promise')?.replayOracleKind).toBe('static_recheck');
  const f = report.eligibleCandidates[0]!.finding;
  const prompt = buildRepairPrompt({ selectedFinding: f } as AnalysisResult, 1, null);
  expect(prompt).toContain('send()');
  expect(prompt).toContain(promise);
  expect(prompt).toContain('what happens if the promise rejects');
});
