import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { DifferentialReplayResult, StaticFinding } from './types.js';
import type { TestRun } from './crew/messages.js';
import { inspectBug, type BugCheck } from './sonar-bug-check.js';
import { STATIC_METHOD } from './sonar-bug-target.js';

export interface CompilerObservation {
  readonly method: typeof STATIC_METHOD;
  readonly check: BugCheck;
  readonly types: string;
  readonly diagnostics: readonly string[];
  readonly suppressions: readonly string[];
  readonly diagnosticsUnavailable?: string;
}

export type CompilerComparison = { outcome: 'pass' | 'fail' | 'not_run'; reason?: string };

function within(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

const message = (d: ts.Diagnostic) => `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;

function loadProject(root: string, file: string) {
  const nearest = ts.findConfigFile(path.dirname(file), (name) => within(root, name) && ts.sys.fileExists(name));
  const visited = new Set<string>();
  const key = (name: string) => ts.sys.useCaseSensitiveFileNames ? path.normalize(name) : path.normalize(name).toLowerCase();
  function covering(config: string): ts.ParsedCommandLine | undefined {
    if (visited.has(key(config)) || !within(root, config)) return;
    visited.add(key(config));
    const parsed = ts.getParsedCommandLineOfConfigFile(config, { noEmit: true }, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(message(d)); },
    });
    if (!parsed) throw new Error(`could not load ${path.relative(root, config)}`);
    const fatal = parsed.errors.find((d) => d.category === ts.DiagnosticCategory.Error && d.code !== 18003);
    if (fatal) throw new Error(message(fatal));
    if (parsed.fileNames.some((name) => key(name) === key(file))) return parsed;
    for (const reference of parsed.projectReferences ?? []) {
      const candidate = covering(ts.resolveProjectReferencePath(reference));
      if (candidate) return candidate;
    }
  }
  const project = nearest ? covering(nearest) : undefined;
  return project ? { ...project, mode: 'project' as const } : {
    fileNames: [file], options: { strict: true, skipLibCheck: true, noEmit: true, types: [], target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext, jsx: ts.JsxEmit.Preserve }, mode: 'standalone' as const, projectReferences: undefined,
  };
}

function added(base: readonly string[], head: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const item of base) counts.set(item, (counts.get(item) ?? 0) + 1);
  return head.filter((item) => {
    const count = counts.get(item) ?? 0;
    if (count === 0) return true;
    counts.set(item, count - 1);
    return false;
  });
}

export function compareCompilerObservations(base?: CompilerObservation, head?: CompilerObservation): CompilerComparison {
  const errors = added(base?.diagnostics ?? [], head?.diagnostics ?? []);
  const unavailable = [base, head].flatMap((r) => r ? (r.diagnosticsUnavailable ? [r.diagnosticsUnavailable] : []) : ['compiler worker did not complete']);
  if (!base || !head || unavailable.length) return { outcome: 'not_run', reason: unavailable.join('; ') };
  if (errors.length) return { outcome: 'fail', reason: `new TypeScript errors: ${errors.slice(0, 5).join('; ')}` };
  if (added(base.suppressions, head.suppressions).length) return { outcome: 'fail', reason: 'new compiler or Sonar suppression in a changed file' };
  return { outcome: 'pass' };
}

/** Uses Nightwatch's compiler, never imports target code, emits, or loads project plugins. */
export function observeCompiler(root: string, finding: StaticFinding, base: boolean, changedFiles: readonly string[]): CompilerObservation {
  const diagnostics: string[] = [];
  const suppressions: string[] = [];
  let check: BugCheck = { status: 'rejected', reason: 'the flagged source file was removed' };
  const types: string[] = [];
  let diagnosticsUnavailable: string | undefined;
  try {
    const projects = new Map<string, ts.Program>();
    const files = new Set([finding.file, ...changedFiles]);
    for (const relative of files) {
      const file = path.resolve(root, relative);
      if (!within(root, file)) throw new Error(`source path is outside the checkout: ${relative}`);
      if (!fs.existsSync(file)) continue;
      if (!within(fs.realpathSync(root), fs.realpathSync(file))) throw new Error(`source resolves outside the checkout: ${relative}`);
      const project = loadProject(root, file);
      const key = JSON.stringify([project.fileNames, project.options]);
      let program = projects.get(key);
      if (!program) {
        program = ts.createProgram({ rootNames: project.fileNames, options: project.options, projectReferences: project.projectReferences });
        projects.set(key, program);
        const fatal = [...program.getConfigFileParsingDiagnostics(), ...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()]
          .find((d) => d.category === ts.DiagnosticCategory.Error);
        // Missing ambient dependency types weaken the checker; other errors make its configuration unusable.
        if (fatal && fatal.code !== 2688) throw new Error(message(fatal));
      }
      const source = program.getSourceFile(file);
      if (!source) throw new Error(`compiler did not load ${relative}`);
      const fileErrors = [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]
        .filter((d) => d.category === ts.DiagnosticCategory.Error);
      const missingTypes = [...program.getOptionsDiagnostics(), ...fileErrors].some((d) =>
        [2307, 2688, 2792, 2834, 2835, 7016].includes(d.code));
      types.push(`${relative}: ${project.mode === 'standalone' ? 'project types not loaded (standalone TypeScript checker)' :
        missingTypes ? 'project config loaded; some dependency types unavailable' : 'project types loaded'}`);
      const starts = source.getLineStarts();
      const lineText = (line: number) => line < starts.length ? source.text.slice(starts[line], starts[line + 1]).trim() : '';
      for (const d of fileErrors) {
        const context = d.start === undefined ? '' : lineText(source.getLineAndCharacterOfPosition(d.start).line);
        const detail = message(d).replaceAll(root, '<checkout>').replaceAll(root.replaceAll('\\', '/'), '<checkout>');
        diagnostics.push(`${relative}: ${detail} [${context}]`);
      }
      for (const match of source.text.matchAll(/(?:\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)/g)) {
        if (/nosonar|@ts-(?:ignore|expect-error|nocheck)|(?:eslint|sonar)[- :]+disable/i.test(match[0])) {
          const start = source.getLineAndCharacterOfPosition(match.index).line;
          const end = source.getLineAndCharacterOfPosition(match.index + match[0].length).line;
          const context = lineText(start).replace(match[0], '').trim() || lineText(end + 1);
          suppressions.push(`${relative}: ${match[0].trim()} [${context}]`);
        }
      }
      if (relative === finding.file) check = inspectBug(finding, source, program.getTypeChecker(), base);
    }
  } catch (error) {
    diagnosticsUnavailable = `TypeScript compiler unavailable: ${error instanceof Error ? error.message : String(error)}`;
    check = { status: 'not_run', reason: diagnosticsUnavailable };
  }
  return { method: STATIC_METHOD, check, types: types.join('; ') || 'project types not loaded', diagnostics, suppressions, diagnosticsUnavailable };
}

export function compilerVerdict(replay: DifferentialReplayResult): TestRun | undefined {
  const result = replay.typeScriptCheck;
  if (!result) return;
  if (result.outcome === 'fail' || result.outcome === 'not_run') return result;
  const checks = [replay.base.compilerObservation?.check, replay.head.compilerObservation?.check];
  const reason = checks.find((check) => check?.status === 'not_run')?.reason;
  if (reason) return { outcome: 'not_run', reason };
  if (replay.differentialVerdict === 'unfixed') return { outcome: 'fail', reason: checks[1]?.reason ?? 'the original expression was not repaired' };
}

export function compilerDetails(replay: DifferentialReplayResult): Record<string, unknown> {
  if (!replay.typeScriptCheck) return {};
  const base = replay.base.compilerObservation;
  const head = replay.head.compilerObservation;
  return { staticMethod: STATIC_METHOD, typeScriptCheck: replay.typeScriptCheck,
    typeResolution: `Base: ${base?.types ?? 'unavailable'}. Fix: ${head?.types ?? 'unavailable'}.`,
    rejectionBehavior: head?.check.rejectionBehavior, timingReview: head?.check.timingReview };
}
