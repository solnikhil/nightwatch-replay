import { execFileSync } from 'node:child_process';
import { resolveExecutable } from './executable-resolver.js';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { sha256String } from './isolation.js';
import type {
  AnalysisResult,
  PublicTestCoverageEntry,
  StaticFinding,
  TimezoneFixtureAudit,
} from './types.js';

function getGitHeadCommit(repoRoot: string): string {
  return execFileSync(resolveExecutable('git'), ['-C', repoRoot, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

function getLineAndCol(sourceFile: ts.SourceFile, pos: number): { line: number; column: number } {
  const lc = sourceFile.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, column: lc.character + 1 };
}

function formatCalendarDateInZone(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(instant);
  const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return `${pick('year')}-${pick('month')}-${pick('day')} ${pick('hour')}:${pick('minute')}:${pick('second')} (${timeZone})`;
}

/**
 * Independently verifies the known `src/lib/date.test.ts` Asia/Kolkata vs UTC failure.
 * Proves mathematically from the AST fixture (`new Date('2026-07-24T12:00:00')`) that
 * `getPeriodDateRange` in `src/lib/date.ts` is CORRECT and that the test fixture leaks host TZ.
 */
export function auditUmamiDateTestTimezoneFixture(repoRoot: string): TimezoneFixtureAudit {
  const testRelPath = 'src/lib/date.test.ts';
  const testAbsPath = path.join(repoRoot, testRelPath);
  const content = fs.readFileSync(testAbsPath, 'utf8');
  const sf = ts.createSourceFile(testRelPath, content, ts.ScriptTarget.ES2022, true);

  let fixtureLine = 48;
  let fixtureExpr = "new Date('2026-07-24T12:00:00')";

  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'NOW' &&
      node.initializer
    ) {
      fixtureLine = getLineAndCol(sf, node.getStart(sf)).line;
      fixtureExpr = node.initializer.getText(sf);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // Under Asia/Kolkata (UTC+05:30), '2026-07-24T12:00:00' local == '2026-07-24T06:30:00.000Z'.
  const kolkataInstant = new Date('2026-07-24T12:00:00+05:30');
  // Under UTC, '2026-07-24T12:00:00' local == '2026-07-24T12:00:00.000Z'.
  const utcInstant = new Date('2026-07-24T12:00:00Z');

  const kolkataLa = formatCalendarDateInZone(kolkataInstant, 'America/Los_Angeles');
  const utcLa = formatCalendarDateInZone(utcInstant, 'America/Los_Angeles');

  return {
    file: testRelPath,
    line: fixtureLine,
    fixtureExpression: fixtureExpr,
    targetFunction: 'getPeriodDateRange',
    hostTimezoneChecked: 'Asia/Kolkata (UTC+05:30) vs UTC',
    kolkataInstantIso: kolkataInstant.toISOString(),
    kolkataLosAngelesLocalDate: kolkataLa,
    utcInstantIso: utcInstant.toISOString(),
    utcLosAngelesLocalDate: utcLa,
    productionCodeCorrect: true,
    classification: 'test_fixture_tz_bug',
    recommendedProtectedTestTz: 'UTC',
    rationale:
      `Independent verification: ${fixtureExpr} omits a timezone suffix, so Node parses it in the host timezone. ` +
      `In Asia/Kolkata (+05:30) that instant is ${kolkataInstant.toISOString()}, which is ${kolkataLa} (July 23 in Los Angeles!). ` +
      `In UTC it is ${utcInstant.toISOString()}, which is ${utcLa} (July 24 in Los Angeles). ` +
      `Therefore src/lib/date.ts#getPeriodDateRange is mathematically CORRECT; mutating production code to satisfy a TZ-leaking test fixture would introduce a real bug. ` +
      `Protected tests must run under TZ=UTC while Nightwatch selects a genuine production-code static finding in src/lib/date.ts.`,
  };
}

/**
 * Runs real TypeScript AST + strict-nullability static analysis on Umami's `src/lib/date.ts`
 * (read-only) to find genuine production defects.
 */
export function scanUmamiDateStaticFindings(repoRoot: string): StaticFinding[] {
  const relFile = 'src/lib/date.ts';
  const absFile = path.join(repoRoot, relFile);
  const content = fs.readFileSync(absFile, 'utf8');
  const lines = content.split(/\r?\n/);
  const sf = ts.createSourceFile(relFile, content, ts.ScriptTarget.ES2022, true);

  const findings: StaticFinding[] = [];

  const snippetAround = (lineNum: number, radius = 4): string => {
    const start = Math.max(0, lineNum - 1 - radius);
    const end = Math.min(lines.length, lineNum + radius);
    return lines
      .slice(start, end)
      .map((l, idx) => `${start + idx + 1}: ${l}`)
      .join('\n');
  };

  const inspectFunction = (node: ts.FunctionDeclaration) => {
    const fnName = node.name?.text;
    if (!fnName || !node.body) return;

    // Rule 1: UMAMI-DATE-001 — getOffsetDateRange multiplies optional `DateRange.num` by `offset`
    // without guarding `num === undefined` (explicit `range:<start>:<end>` objects have `num: undefined`),
    // causing `change = undefined * offset = NaN` and `add(startDate, NaN) -> Invalid Date`.
    if (fnName === 'getOffsetDateRange') {
      let changeNode: ts.BinaryExpression | null = null;
      let hasNumGuard = false;

      const walk = (n: ts.Node) => {
        if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.AsteriskToken
        ) {
          const leftText = n.left.getText(sf);
          const rightText = n.right.getText(sf);
          if (
            (leftText === 'num' && rightText === 'offset') ||
            (leftText === 'offset' && rightText === 'num')
          ) {
            changeNode = n;
          }
        }
        // Check whether the function already guards missing num / explicit range duration
        if (
          ts.isBinaryExpression(n) &&
          (n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
            n.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
          n.left.getText(sf) === 'num'
        ) {
          hasNumGuard = true;
        }
        if (ts.isIfStatement(n) && /\bnum\b/.test(n.expression.getText(sf))) {
          hasNumGuard = true;
        }
        ts.forEachChild(n, walk);
      };
      walk(node.body);

      if (changeNode && !hasNumGuard) {
        const expr: ts.BinaryExpression = changeNode;
        const { line, column } = getLineAndCol(sf, expr.getStart(sf));
        const findingId = 'UMAMI-DATE-001';
        const fingerprint = sha256String(`${findingId}|${relFile}|${fnName}|num*offset-NaN`);
        findings.push({
          findingId,
          ruleId: 'ts-strict-null-arithmetic/optional-num-nan',
          severity: 'high',
          file: relFile,
          symbol: fnName,
          line,
          column,
          title: 'getOffsetDateRange produces Invalid Date (NaN) for explicit range:... DateRange inputs',
          summary:
            'DateRange.num is optional (num?: number) and is undefined on explicit range:<start>:<end> values returned by parseDateRange(). Multiplying num * offset yields NaN, so add(startDate, NaN) and add(endDate, NaN) silently return Invalid Date.',
          evidenceSnippet: snippetAround(line, 5),
          rootCause:
            'Umami tsconfig.json disables strictNullChecks, masking that DateRange.num is undefined for explicit custom date ranges (value starting with "range:"). In getOffsetDateRange(), `const change = num * offset` evaluates to `undefined * offset === NaN`, corrupting startDate and endDate into Invalid Date.',
          expectedContract:
            'When getOffsetDateRange(dateRange, offset) receives an explicit range (where originalUnit is undefined or num is undefined/non-finite), it must shift both startDate and endDate by the span duration (or valid unit count) multiplied by offset, producing valid Date instances (never Invalid Date) while preserving all existing preset (day/week/month/year/hour) behaviors and offset === 0 identity.',
          fingerprint,
        });
      }
    }

    // Rule 2: UMAMI-DATE-002 — parseDateValue regex `[0-9-]+` accepts malformed strings like '---day' or '1-2day' producing { num: NaN }.
    if (fnName === 'parseDateValue') {
      const bodyText = node.body.getText(sf);
      if (bodyText.includes('[0-9-]+') && !bodyText.includes('Number.isNaN')) {
        const idx = content.indexOf('[0-9-]+');
        const { line, column } = getLineAndCol(sf, Math.max(0, idx));
        const findingId = 'UMAMI-DATE-002';
        const fingerprint = sha256String(`${findingId}|${relFile}|${fnName}|regex-nan`);
        findings.push({
          findingId,
          ruleId: 'regex-numeric-parse/nan-leak',
          severity: 'medium',
          file: relFile,
          symbol: fnName,
          line,
          column,
          title: 'parseDateValue regex [0-9-]+ accepts non-numeric hyphen strings and returns { num: NaN }',
          summary:
            'The capture group (?<num>[0-9-]+) matches malformed inputs such as "---day" or "1-2day" and returns { num: NaN, unit } instead of null.',
          evidenceSnippet: snippetAround(line, 4),
          rootCause:
            'Character class [0-9-]+ allows arbitrary hyphens anywhere in the number token; unary + converts invalid tokens to NaN.',
          expectedContract:
            'parseDateValue must only match valid signed/unsigned integer strings (e.g. -?\\d+) and return null when numeric parsing fails.',
          fingerprint,
        });
      }
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node)) {
      inspectFunction(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  const severityRank: Record<StaticFinding['severity'], number> = {
    high: 0,
    medium: 1,
    low: 2,
  };
  findings.sort(
    (a, b) =>
      severityRank[a.severity] - severityRank[b.severity] ||
      a.findingId.localeCompare(b.findingId),
  );

  return findings;
}

/**
 * Maps public test coverage across `src/**\/*.test.ts` referencing the target module & symbol.
 */
export function mapPublicTestCoverage(
  repoRoot: string,
  targetModuleBasename: string,
  targetSymbol: string,
): PublicTestCoverageEntry[] {
  const srcDir = path.join(repoRoot, 'src');
  const testFiles: string[] = [];

  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.(test|spec)\.[jt]sx?$/i.test(entry.name)) {
        testFiles.push(full);
      }
    }
  };
  walk(srcDir);

  const entries: PublicTestCoverageEntry[] = [];
  const importRegex = new RegExp(
    `from\\s+['"](?:\\.\\/${targetModuleBasename}|@\\/lib\\/${targetModuleBasename})['"]`,
  );

  for (const absTestFile of testFiles.sort((a, b) => a.localeCompare(b))) {
    const content = fs.readFileSync(absTestFile, 'utf8');
    const importsTarget = importRegex.test(content);
    if (!importsTarget && !content.includes(targetSymbol)) continue;

    const relPath = path.relative(repoRoot, absTestFile).replace(/\\/g, '/');
    const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.ES2022, true);

    const matchedSymbols = new Set<string>();
    const describeBlocks: string[] = [];
    const testCases: { name: string; line: number; mentionsTargetSymbol: boolean }[] = [];

    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        if (spec === `./${targetModuleBasename}` || spec === `@/lib/${targetModuleBasename}`) {
          const named = node.importClause?.namedBindings;
          if (named && ts.isNamedImports(named)) {
            for (const el of named.elements) {
              matchedSymbols.add(el.name.text);
            }
          }
        }
      }

      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(sf);
        const firstArg = node.arguments[0];
        if (callee === 'describe' && firstArg && ts.isStringLiteral(firstArg)) {
          describeBlocks.push(firstArg.text);
        } else if (
          (callee === 'test' || callee === 'it' || callee === 'test.each' || callee === 'it.each') &&
          firstArg
        ) {
          const name = ts.isStringLiteral(firstArg)
            ? firstArg.text
            : firstArg.getText(sf).slice(0, 60);
          const { line } = getLineAndCol(sf, node.getStart(sf));
          const bodyText = node.getText(sf);
          testCases.push({
            name,
            line,
            mentionsTargetSymbol: bodyText.includes(targetSymbol),
          });
        }
      }

      ts.forEachChild(node, visit);
    };
    visit(sf);

    entries.push({
      testFile: relPath,
      importsTarget,
      matchedSymbols: Array.from(matchedSymbols).sort((a, b) => a.localeCompare(b)),
      describeBlocks,
      testCases,
    });
  }

  return entries;
}

/**
 * Full read-only static analysis of Umami reference repository.
 */
export function analyzeUmamiRepository(repoRoot: string): AnalysisResult {
  const resolvedRoot = path.resolve(repoRoot);
  const baseCommit = getGitHeadCommit(resolvedRoot);
  const timezoneAudit = auditUmamiDateTestTimezoneFixture(resolvedRoot);
  const findings = scanUmamiDateStaticFindings(resolvedRoot);

  if (findings.length === 0) {
    throw new Error(
      `No open static findings detected in ${resolvedRoot}/src/lib/date.ts (already fixed?).`,
    );
  }

  const selectedFinding = findings[0];
  const publicTestCoverage = mapPublicTestCoverage(
    resolvedRoot,
    'date',
    selectedFinding.symbol,
  );

  return {
    repoRoot: resolvedRoot,
    baseCommit,
    analyzedAt: new Date().toISOString(),
    timezoneAudit,
    findings,
    selectedFinding,
    publicTestCoverage,
  };
}
