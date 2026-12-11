import ts from "typescript";
import { sourceError } from "./access/ownership";
import { initializer, type sourceProgram } from "./access/program";
import { literalValues, parameter } from "./tinybird-access-targets";

type Program = ReturnType<typeof sourceProgram>;
const unsupportedSql = /\b(?:FROM|JOIN|UNION)\b|;/i;

export function sqlFrom(sql: string): string | undefined {
  const query = sql.trim().replace(/;$/, "");
  const from = /^SELECT\b([\s\S]*?)\sFROM\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(query);
  if (!from?.[2] || unsupportedSql.test(from[1] ?? "")) return;
  const tail = from[3];
  return !tail || (/^(?:WHERE|FORMAT)\b/i.test(tail) && !unsupportedSql.test(tail))
    ? from[2]
    : undefined;
}

function rejectsInvalidId(body: ts.Statement): body is ts.IfStatement {
  if (!ts.isIfStatement(body) || body.elseStatement) return false;
  const rejected = ts.isBlock(body.thenStatement)
    ? body.thenStatement.statements
    : [body.thenStatement];
  const [first] = rejected;
  return rejected.length === 1 && first !== undefined && ts.isThrowStatement(first);
}

function idValidator(
  statements: ts.NodeArray<ts.Statement>,
  value: ts.BindingName,
  checker: ts.TypeChecker,
): boolean {
  const [guard, result] = statements;
  if (
    statements.length !== 2 ||
    !guard ||
    !rejectsInvalidId(guard) ||
    !result ||
    !ts.isReturnStatement(result) ||
    !result.expression ||
    !ts.isPrefixUnaryExpression(guard.expression) ||
    guard.expression.operator !== ts.SyntaxKind.ExclamationToken
  )
    return false;
  const check = guard.expression.operand;
  if (!ts.isCallExpression(check) || !ts.isPropertyAccessExpression(check.expression)) return false;
  const [arg] = check.arguments;
  const symbol = checker.getSymbolAtLocation(value);
  const regex = initializer(check.expression.expression, checker);
  return (
    symbol !== undefined &&
    arg !== undefined &&
    checker.getSymbolAtLocation(arg) === symbol &&
    checker.getSymbolAtLocation(result.expression) === symbol &&
    check.expression.name.text === "test" &&
    ts.isRegularExpressionLiteral(regex) &&
    regex.text === "/^[A-Za-z0-9_-]+$/u"
  );
}

function isValidatedId(node: ts.Expression, checker: ts.TypeChecker): boolean {
  if (!ts.isCallExpression(node)) return false;
  const method = checker.getResolvedSignature(node)?.declaration;
  if (!method || !ts.isFunctionDeclaration(method) || !method.body) return false;
  const value = method.parameters[0]?.name;
  return value !== undefined && idValidator(method.body.statements, value, checker);
}

function guardedProperty(node: ts.PropertyAccessExpression, checker: ts.TypeChecker): boolean {
  const receiver = checker.getSymbolAtLocation(node.expression);
  if (!receiver) return false;
  for (let child: ts.Node = node; child.parent; child = child.parent) {
    const parent = child.parent;
    if (!ts.isConditionalExpression(parent) || parent.whenTrue !== child) continue;
    const guard = parent.condition;
    if (
      ts.isBinaryExpression(guard) &&
      guard.operatorToken.kind === ts.SyntaxKind.InKeyword &&
      ts.isStringLiteralLike(guard.left) &&
      guard.left.text === node.name.text &&
      checker.getSymbolAtLocation(guard.right) === receiver
    )
      return true;
  }
  return false;
}

function unresolved(node: ts.Node): never {
  throw sourceError(node, "cannot resolve Tinybird SQL FROM target: unsupported interpolation");
}

function propertyName(node: ts.PropertyName): string {
  return ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : unresolved(node);
}

function literalProperty(
  value: ts.Expression,
  property: ts.PropertyAccessExpression,
  checker: ts.TypeChecker,
) {
  const object = initializer(value, checker);
  if (!ts.isObjectLiteralExpression(object)) return unresolved(value);
  const fields = new Map<string, ts.Expression>();
  for (const member of object.properties) {
    if (!ts.isPropertyAssignment(member)) return unresolved(member);
    const name = propertyName(member.name);
    if (fields.has(name)) return unresolved(member);
    fields.set(name, member.initializer);
  }
  const field = fields.get(property.name.text);
  if (!field && !guardedProperty(property, checker)) return unresolved(value);
  return field;
}

function expandParameter(
  node: ts.Expression,
  quoted: boolean,
  visited: ReadonlySet<ts.Node>,
  program: Program,
): string[] {
  const property = ts.isPropertyAccessExpression(node) ? node : undefined;
  const param = parameter(property?.expression ?? node, program.checker);
  if (!param || !ts.isFunctionLike(param.parent)) return unresolved(node);
  const { calls, references } = program.uses(param.parent);
  if (!calls.length || references.length) return unresolved(node);
  const index = param.parent.parameters.indexOf(param);
  const bound = calls.flatMap((call) => {
    const value = call.arguments[index] ?? param.initializer;
    if (!value) return unresolved(call);
    const field = property ? literalProperty(value, property, program.checker) : value;
    return field ? expand(field, quoted, visited, program) : [];
  });
  return bound.length ? bound : unresolved(node);
}

function expand(
  node: ts.Expression,
  quoted: boolean,
  seen: ReadonlySet<ts.Node>,
  program: Program,
): string[] {
  const { checker } = program;
  const values = literalValues(node, checker);
  if (values.length) return values;
  if (seen.has(node)) return unresolved(node);
  const visited = new Set([...seen, node]);
  const expr = initializer(node, checker);
  if (expr !== node) return expand(expr, quoted, visited, program);
  if (ts.isParenthesizedExpression(node)) return expand(node.expression, quoted, visited, program);
  if (ts.isConditionalExpression(node)) {
    return [node.whenTrue, node.whenFalse].flatMap((branch) =>
      expand(branch, quoted, visited, program),
    );
  }
  if (ts.isTemplateExpression(node)) return expandTemplate(node, visited, program);
  // A validated ID occupies a whole quoted value and cannot introduce SQL syntax.
  if (quoted && isValidatedId(node, checker)) return ["_"];
  return expandParameter(node, quoted, visited, program);
}

function expandTemplate(
  node: ts.TemplateExpression,
  visited: ReadonlySet<ts.Node>,
  program: Program,
): string[] {
  let text = [node.head.text];
  let before = node.head.text;
  for (const { expression, literal } of node.templateSpans) {
    const quoted = before.endsWith("'") && literal.text.startsWith("'");
    const values = expand(expression, quoted, visited, program);
    if (values.some((value) => unsupportedSql.test(value))) unresolved(expression);
    text = text.flatMap((prefix) => values.map((value) => prefix + value + literal.text));
    before = literal.text;
  }
  return text;
}

export function checkSqlInterpolations(query: ts.TemplateExpression, program: Program): void {
  if (expandTemplate(query, new Set(), program).some((sql) => sqlFrom(sql) === undefined)) {
    unresolved(query);
  }
}
