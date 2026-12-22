import ts from 'typescript';
import type { StaticFinding } from './types.js';
import { code, enclosingStatement, isFunction, member, scopeOf, statementShell, timingReview, unwrap, visit } from './sonar-bug-target.js';

export type BugCheck = {
  status: 'defect' | 'fixed' | 'rejected' | 'not_run';
  reason: string;
  rejectionBehavior?: string;
  timingReview?: string;
};

function isPromise(checker: ts.TypeChecker, type: ts.Type): boolean {
  if (type.isUnion()) return type.types.every((t) => isPromise(checker, t));
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) return false;
  const awaited = checker.getAwaitedType(type);
  return !!type.getProperty('then') && !!awaited && awaited !== type;
}

function isNoOp(expression: ts.Expression): boolean {
  expression = unwrap(expression);
  return ts.isVoidExpression(expression) && ts.isNumericLiteral(unwrap(expression.expression)) ||
    ts.isIdentifier(expression) && expression.text === 'undefined' || constantTruthiness(expression) !== undefined;
}

function handlesRejection(handler: ts.Expression | undefined, checker: ts.TypeChecker, seen = new Set<ts.Node>()): boolean {
  if (!handler) return false;
  handler = unwrap(handler);
  if (seen.has(handler)) return false;
  seen.add(handler);
  if (isFunction(handler)) return meaningfulBody(handler.body);
  if (ts.isPropertyAccessExpression(handler) && ts.isIdentifier(handler.expression) && handler.expression.text === 'console' &&
      ['error', 'warn', 'log', 'info'].includes(handler.name.text)) {
    const receiver = checker.getSymbolAtLocation(handler.expression);
    if (receiver?.declarations?.length && receiver.declarations.every((d) => d.getSourceFile().isDeclarationFile) &&
        checker.getTypeAtLocation(handler).getCallSignatures().length) return true;
  }
  const location = ts.isPropertyAccessExpression(handler) ? handler.name : handler;
  let symbol = checker.getSymbolAtLocation(location);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  return symbol?.declarations?.some((d) => {
    if (isFunction(d)) return meaningfulBody(d.body);
    return (ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d) || ts.isPropertyDeclaration(d)) &&
      !!d.initializer && handlesRejection(d.initializer, checker, seen);
  }) ?? false;
}

function meaningfulBody(node: ts.Node): boolean {
  const recovery = (expr: ts.Expression) => {
    const value = unwrap(expr);
    return !(ts.isVoidExpression(value) || ts.isIdentifier(value) && value.text === 'undefined' ||
      member(value, 'reject') && code(value.expression.expression) === 'Promise');
  };
  if (!ts.isBlock(node)) return ts.isExpression(node) && recovery(node);
  if (node.statements.some((s) => ts.isThrowStatement(s) || ts.isReturnStatement(s) && s.expression && !recovery(s.expression))) return false;
  return node.statements.some((s) => ts.isExpressionStatement(s) && !isNoOp(s.expression) ||
    ts.isReturnStatement(s) && !!s.expression && recovery(s.expression) ||
    ts.isBlock(s) && meaningfulBody(s));
}

function promiseHandling(operation: ts.Expression, checker: ts.TypeChecker, file: string, base: boolean): BugCheck {
  let node = operation;
  let handler: ts.Expression | undefined;
  let firstHandler: ts.Expression | undefined;
  while (true) {
    const parent = node.parent;
    if ((ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent) ||
         ts.isNonNullExpression(parent) || ts.isSatisfiesExpression(parent)) && parent.expression === node) {
      node = parent;
      continue;
    }
    if (ts.isAwaitExpression(parent) && parent.expression === node) {
      const timing = timingReview(file, scopeOf(operation).fn);
      return { status: 'fixed', reason: 'the original promise is awaited',
        rejectionBehavior: firstHandler ? handlerBehavior(firstHandler) :
          'If the promise rejects, the await throws at this call site; enclosing error handling or the async caller receives the error.',
        ...(timing ? { timingReview: timing } : {}) };
    }
    if (ts.isReturnStatement(parent) || isFunction(parent) && parent.body === node) {
      const fn = scopeOf(operation).fn;
      const context = fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) ? checker.getContextualType(fn) : undefined;
      if (context?.getCallSignatures().some((s) => s.getReturnType().flags & ts.TypeFlags.Void)) {
        return { status: 'rejected', reason: 'the callback contract discards its return value' };
      }
      return { status: 'fixed', reason: 'the original promise is returned',
        rejectionBehavior: firstHandler ? handlerBehavior(firstHandler) :
          'If the promise rejects, the rejection is passed back to the caller through the returned promise.' };
    }
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node && ts.isCallExpression(parent.parent) &&
        parent.parent.expression === parent && ['catch', 'then', 'finally'].includes(parent.name.text)) {
      node = parent.parent;
      // Only a terminal rejection handler handles the resulting chain as well as the original promise.
      handler = member(node, 'catch') ? node.arguments[0] : member(node, 'then') ? node.arguments[1] : undefined;
      firstHandler ??= handler;
      if (!base && (member(node, 'catch') || handler) && !handlesRejection(handler, checker)) {
        return { status: 'rejected', reason: 'the promise chain has an empty or unproven rejection handler' };
      }
      continue;
    }
    const discarded = ts.isExpressionStatement(parent) || ts.isVoidExpression(parent);
    if (discarded && handler && base && !handlesRejection(handler, checker) && !isFunction(unwrap(handler)) &&
        checker.getTypeAtLocation(handler).getCallSignatures().length > 0) {
      return { status: 'rejected', reason: 'the baseline already passes a callable rejection handler; its body was not proven' };
    }
    if (discarded && handlesRejection(handler, checker) && (base || !ts.isVoidExpression(parent))) {
      return { status: 'fixed', reason: 'a terminal rejection handler consumes the original promise rejection',
        rejectionBehavior: handlerBehavior(firstHandler ?? handler!, firstHandler === handler) };
    }
    if (ts.isExpressionStatement(parent) || ts.isVoidExpression(parent)) {
      return { status: 'defect', reason: 'the promise is discarded without a substantive rejection handler' };
    }
    return { status: 'rejected', reason: 'could not establish what consumes this promise' };
  }
}

function handlerBehavior(handler: ts.Expression, terminal = false): string {
  const description = code(handler).replace(/\s+/g, ' ').slice(0, 200).replace(/`/g, "'");
  return `If the promise rejects, the rejection is passed to the ${terminal ? 'terminal' : 'first'} handler \`${description}\`.`;
}

function constantTruthiness(input: ts.Expression): boolean | undefined {
  const node = unwrap(input);
  if (ts.isStringLiteralLike(node)) return node.text.length > 0;
  if (ts.isNumericLiteral(node)) return Number(node.text) !== 0;
  if (ts.isBigIntLiteral(node)) return BigInt(node.text.slice(0, -1)) !== 0n;
  if (node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword || ts.isVoidExpression(node)) return false;
  if (node.kind === ts.SyntaxKind.TrueKeyword || ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node) ||
      ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isRegularExpressionLiteral(node) || ts.isTemplateExpression(node)) {
    // A template with substitutions can evaluate to an empty string if it has no literal content.
    if (ts.isTemplateExpression(node)) return node.head.text || node.templateSpans.some((s) => s.literal.text) ? true : undefined;
    return true;
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = constantTruthiness(node.operand);
    return inner === undefined ? undefined : !inner;
  }
}

function isForwarder(node: ts.Expression, original: ts.Expression): boolean {
  node = unwrap(node);
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return false;
  const value = node.parameters[0]?.name;
  if (!value || !ts.isIdentifier(value)) return false;
  const body = node.body;
  const result = ts.isBlock(body) && body.statements.length === 1 && ts.isReturnStatement(body.statements[0]!)
    ? body.statements[0]!.expression : !ts.isBlock(body) ? body : undefined;
  return !!result && ts.isCallExpression(result) && code(result.expression) === code(original) &&
    result.arguments.length === 1 && code(result.arguments[0]!) === value.text;
}

/** A baseline must prove the exact defect. A candidate must prove a particular repair, not absence of text. */
export function inspectBug(finding: StaticFinding, sf: ts.SourceFile, checker: ts.TypeChecker, base: boolean): BugCheck {
  const target = finding.bugTarget;
  const reject = (reason: string): BugCheck => ({ status: 'rejected', reason });
  if (!target) return reject('no frozen expression and scope');
  const matches: ts.Expression[] = [];
  visit(sf, (node) => {
    if (ts.isExpression(node) && JSON.stringify(scopeOf(node).scope) === JSON.stringify(target.scope)) matches.push(node);
  });
  if (finding.ruleId === 'typescript:S9383') {
    const operations = matches.filter((n) => !ts.isParenthesizedExpression(n) && code(n) === target.expression);
    if (operations.length !== 1) return reject('the original promise expression is absent or ambiguous in its enclosing function');
    const operation = operations[0]!;
    const type = checker.getTypeAtLocation(operation);
    if (!isPromise(checker, type)) {
      return type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)
        ? { status: 'not_run', reason: 'the TypeScript checker could not resolve the type of the original promise expression' }
        : reject('the flagged expression is not provably a promise');
    }
    return promiseHandling(operation, checker, finding.file, base);
  }

  const original = ts.createSourceFile('expression.ts', `(${target.expression});`, ts.ScriptTarget.Latest, true);
  const statement = original.statements[0];
  if (!statement || !ts.isExpressionStatement(statement)) return reject('invalid frozen expression');
  const expression = unwrap(statement.expression);
  const unchanged = matches.filter((node) => code(node) === target.expression);
  let defect = false;
  let repairs: ts.Expression[] = [];
  if (finding.ruleId === 'typescript:S7727' && member(expression, 'map')) {
    const callback = expression.arguments[0] && unwrap(expression.arguments[0]);
    defect = !!callback && (ts.isIdentifier(callback) || ts.isPropertyAccessExpression(callback));
    if (callback) repairs = matches.filter((node) => member(node, 'map') && node.arguments.length === expression.arguments.length &&
      code(node.expression) === code(expression.expression) && !!node.arguments[0] && isForwarder(node.arguments[0], callback) &&
      node.arguments.slice(1).every((arg, i) => code(arg) === code(expression.arguments[i + 1]!)));
  } else if (finding.ruleId === 'typescript:S3923' && ts.isConditionalExpression(expression)) {
    defect = code(unwrap(expression.whenTrue)) === code(unwrap(expression.whenFalse));
    // Dropping a condition is only safe if evaluating it has no observable work.
    repairs = matches.filter((node) => (ts.isIdentifier(unwrap(expression.condition)) || ts.isLiteralExpression(unwrap(expression.condition)) ||
      [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(unwrap(expression.condition).kind)) &&
      code(node) === code(unwrap(expression.whenTrue)) ||
      ts.isConditionalExpression(node) && code(node.condition) === code(expression.condition) &&
      code(unwrap(node.whenTrue)) !== code(unwrap(node.whenFalse)) &&
      [node.whenTrue, node.whenFalse].some((branch) => code(unwrap(branch)) === code(unwrap(expression.whenTrue))));
  } else if (finding.ruleId === 'typescript:S6638' && ts.isBinaryExpression(expression)) {
    const truth = constantTruthiness(expression.left);
    defect = truth !== undefined;
    const left = unwrap(expression.left);
    if (defect) repairs = matches.filter((node) => (truth || !ts.isVoidExpression(left)) && code(node) === code(unwrap(truth ? left : expression.right)) ||
      ts.isBinaryExpression(node) && node.operatorToken.kind === expression.operatorToken.kind &&
      code(node.right) === code(expression.right) && constantTruthiness(node.left) === undefined);
  }
  if (!defect) return reject('the frozen expression does not demonstrate the rule');
  repairs = repairs.filter((node) => {
    const statement = enclosingStatement(node);
    return statementShell(node) === target.statementShell && (!statement || !target.otherStatements?.includes(code(statement)));
  });
  if (unchanged.length === 1 && base) return { status: 'defect', reason: 'the flagged expression still exhibits the defect' };
  if (unchanged.length !== 0) return reject('the flagged expression is unchanged or ambiguous');
  return repairs.length === 1 ? { status: 'fixed', reason: 'the flagged expression has a matching repair' }
    : reject('no unambiguous repair of the flagged expression in its enclosing function');
}

