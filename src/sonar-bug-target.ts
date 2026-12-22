import ts from 'typescript';

export const BUG_RULES = ['typescript:S9383', 'typescript:S7727', 'typescript:S3923', 'typescript:S6638'] as const;
export type BugRule = typeof BUG_RULES[number];
export const isBugRule = (rule: string): rule is BugRule => BUG_RULES.some((id) => id === rule);
export const STATIC_METHOD = 'TypeScript compiler API: frozen expression text and enclosing function';
export const isTypeScriptSource = (file: string) => /\.(?:[cm]?ts|tsx)$/i.test(file) && !/\.d\.[cm]?ts$/i.test(file);

export interface BugTarget {
  readonly scope: readonly string[];
  readonly text: string;
  readonly expression: string;
  readonly statementShell?: string;
  readonly otherStatements?: readonly string[];
}

type Fn = ts.SignatureDeclaration & { body: ts.Node };
export function isFunction(node: ts.Node): node is Fn {
  return ts.isFunctionLike(node) && 'body' in node && !!node.body;
}

// Printer strips trivia without conflating whitespace inside strings and templates.
const printer = ts.createPrinter({ removeComments: true });
export function code(node: ts.Node): string {
  return printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile()).trim();
}

export function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

export function scopeOf(node: ts.Node): { scope: string[]; fn?: Fn } {
  const scope: string[] = [];
  let fn: Fn | undefined;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (isFunction(parent)) {
      fn ??= parent;
      const owner = parent.parent;
      const name = (ts.isFunctionExpression(parent) || ts.isArrowFunction(parent)) &&
        (ts.isVariableDeclaration(owner) || ts.isPropertyAssignment(owner) || ts.isPropertyDeclaration(owner))
        ? code(owner.name) : parent.name ? code(parent.name) : undefined;
      scope.unshift(name ?? (ts.isCallExpression(owner) ? `${code(owner.expression)} callback ${owner.arguments.findIndex((a) => a === parent)}`
        : ts.isExportAssignment(owner) ? 'default' : '<anonymous>'));
    } else if ((ts.isClassLike(parent) || ts.isModuleDeclaration(parent)) && parent.name) {
      scope.unshift(code(parent.name));
    }
  }
  return { scope, fn };
}

export function visit(node: ts.Node, f: (node: ts.Node) => void): void {
  f(node);
  node.forEachChild((child) => visit(child, f));
}

export function member(call: ts.Node, name: string): call is ts.CallExpression & { expression: ts.PropertyAccessExpression } {
  return ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === name;
}

function promiseOperation(node: ts.Expression): ts.Expression {
  node = unwrap(node);
  while (ts.isAwaitExpression(node) || ts.isVoidExpression(node) || member(node, 'catch') || member(node, 'then') || member(node, 'finally')) {
    node = unwrap(ts.isCallExpression(node) ? (node.expression as ts.PropertyAccessExpression).expression : node.expression);
  }
  return node;
}

function shape(rule: BugRule, node: ts.Node): node is ts.Expression {
  if (rule === 'typescript:S9383') return ts.isCallExpression(node) || ts.isNewExpression(node) ||
    ts.isAwaitExpression(node) || ts.isVoidExpression(node) ||
    ts.isExpression(node) && (ts.isExpressionStatement(node.parent) || ts.isReturnStatement(node.parent));
  if (rule === 'typescript:S7727') return member(node, 'map') && node.arguments.length > 0;
  if (rule === 'typescript:S3923') return ts.isConditionalExpression(node);
  return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.BarBarToken;
}

export function enclosingStatement(node: ts.Node): ts.Statement | undefined {
  for (let current: ts.Node | undefined = node; current && !isFunction(current); current = current.parent) {
    if (ts.isStatement(current)) return current;
  }
}

export function statementShell(expr: ts.Expression): string | undefined {
  const statement = enclosingStatement(expr);
  if (!statement) return;
  const source = expr.getSourceFile();
  const prefix = source.text.slice(statement.getStart(), expr.getStart());
  const suffix = source.text.slice(expr.end, statement.end);
  return code(ts.createSourceFile('statement.tsx', `${prefix}__nightwatch_expression__${suffix}`, ts.ScriptTarget.Latest, true));
}

export function captureBugTarget(sf: ts.SourceFile, rule: BugRule, line: number, column?: number): BugTarget | undefined {
  const starts = sf.getLineStarts();
  const lo = starts[line - 1];
  if (lo === undefined) return;
  const hi = starts[line] ?? sf.end;
  const at = column === undefined ? undefined : lo + column;
  const candidates: ts.Expression[] = [];
  visit(sf, (node) => {
    if (!shape(rule, node)) return;
    const start = node.getStart(sf);
    if (at === undefined ? start >= lo && start < hi : start <= at && at < node.end) candidates.push(node);
  });
  // The Sonar column normally identifies the exact expression/callback. Without a column, don't guess among siblings.
  const pick = at === undefined
    ? candidates.filter((node) => !candidates.some((other) => other !== node && other.getStart(sf) <= node.getStart(sf) && other.end >= node.end))
    : candidates.filter((node) => !candidates.some((other) => other !== node && other.getStart(sf) >= node.getStart(sf) && other.end <= node.end));
  if (pick.length !== 1) return;
  const node = pick[0]!;
  const expression = rule === 'typescript:S9383' ? promiseOperation(node) : node;
  if (!expression) return;
  const scope = scopeOf(expression).scope;
  const target = { scope, text: node.getText(sf), expression: code(expression) };
  if (rule === 'typescript:S9383') return target;
  const containing = enclosingStatement(expression);
  const otherStatements = new Set<string>();
  visit(sf, (other) => {
    if (ts.isStatement(other) && other !== containing && !ts.isBlock(other) &&
        JSON.stringify(scopeOf(other).scope) === JSON.stringify(scope)) otherStatements.add(code(other));
  });
  return { ...target, statementShell: statementShell(expression), otherStatements: [...otherStatements] };
}

export function timingReview(file: string, fn: Fn | undefined): string | undefined {
  if (!fn) return;
  const name = scopeOf(fn.body).scope.at(-1) ?? '';
  const parameters = fn.parameters.map((p) => p.getText()).join(' ');
  if (/(?:^|\/)(?:route\.[cm]?tsx?|(?:pages\/)?api\/)/i.test(file) ||
      /^(?:GET|POST|PATCH|DELETE|PUT|OPTIONS|HEAD|.*Handler|handler|loader|action)$/.test(name) ||
      /(?:Handler|\.(?:get|post|put|patch|delete|use)) callback\b/.test(name) ||
      /\b(?:req|res|request|response|NextRequest|NextApiRequest)\b/i.test(parameters)) {
    return 'Human review: check request latency and response/error ordering because awaiting the call can delay or change the response.';
  }
  if (/^use[A-Z]/.test(name) || /use(?:Effect|LayoutEffect|Callback|Memo) callback/.test(name) ||
      /^[A-Z]/.test(name) || /\.tsx$/i.test(file)) {
    return 'Human review: check render/effect timing because awaiting the call can delay updates or change when errors surface.';
  }
}
