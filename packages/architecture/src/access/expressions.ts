import ts from "typescript";
import { addToIndex, type SourceProgram, visit } from "./program";

export function member(
  expression: ts.Expression,
): { receiver: ts.Expression; name: string } | undefined {
  if (ts.isPropertyAccessExpression(expression)) {
    return { receiver: expression.expression, name: expression.name.text };
  }
  if (
    ts.isElementAccessExpression(expression) &&
    ts.isStringLiteralLike(expression.argumentExpression)
  ) {
    return { receiver: expression.expression, name: expression.argumentExpression.text };
  }
  return undefined;
}

export function unwrap(expression: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression) ||
    ts.isNonNullExpression(expression) ||
    ts.isAwaitExpression(expression) ||
    ts.isTypeAssertionExpression(expression)
  )
    expression = expression.expression;
  return expression;
}

export function bodyOf(fn: ts.SignatureDeclaration | undefined): ts.ConciseBody | undefined {
  return fn && "body" in fn ? fn.body : undefined;
}

export function returns(fn: ts.SignatureDeclaration): ts.Expression[] {
  const body = bodyOf(fn);
  if (!body) return [];
  if (!ts.isBlock(body)) return [body];
  const values: ts.Expression[] = [];
  function scan(node: ts.Node): void {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression) values.push(node.expression);
    ts.forEachChild(node, scan);
  }
  scan(body);
  return values;
}

export function strings(expression: ts.Expression, checker: ts.TypeChecker): string[] {
  const type = checker.getTypeAtLocation(expression);
  const types = type.isUnion() ? type.types : [type];
  return types.every((value) => value.isStringLiteral()) ? types.map((value) => value.value) : [];
}

function parameterPropertyName(node: ts.ParameterDeclaration): ts.Identifier | undefined {
  if (!ts.isConstructorDeclaration(node.parent) || !ts.isIdentifier(node.name)) return;
  return ts.isParameterPropertyDeclaration(node, node.parent) ? node.name : undefined;
}

export function expressionIndex({ files, checker, symbolOf, calls }: SourceProgram) {
  const assignments = new Map<ts.Declaration, ts.Expression[]>();
  const constructors: ts.NewExpression[] = [];
  const callsByDeclaration = new Map<ts.SignatureDeclaration, ts.CallExpression[]>();
  const declarations = new Map<ts.CallExpression, ts.SignatureDeclaration | undefined>();
  function record(symbol: ts.Symbol | undefined, value: ts.Expression): void {
    for (const declaration of symbol?.declarations ?? [])
      addToIndex(assignments, declaration, value);
  }
  function recordField(node: ts.PropertyAssignment | ts.ShorthandPropertyAssignment) {
    const name = node.name.getText().replace(/^["']|["']$/g, "");
    const symbol = checker.getContextualType(node.parent)?.getProperty(name);
    record(symbol, ts.isPropertyAssignment(node) ? node.initializer : node.name);
  }

  function recordParameter(node: ts.ParameterDeclaration) {
    const name = parameterPropertyName(node);
    if (!name) return;
    const instance = checker.getTypeAtLocation(node.parent.parent);
    const symbol = instance.getProperty(name.text);
    // The checker can represent the parameter and its property separately.
    for (const declaration of symbol?.declarations ?? []) {
      if (declaration !== node) addToIndex(assignments, declaration, name);
    }
  }

  function inspect(node: ts.Node) {
    if (ts.isNewExpression(node)) constructors.push(node);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      record(symbolOf(node.left), node.right);
    }
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) recordField(node);
    if (ts.isParameter(node)) recordParameter(node);
  }

  for (const file of files) visit(file, inspect);
  for (const call of calls) {
    const declaration = checker.getResolvedSignature(call)?.declaration;
    if (declaration && ts.isFunctionLike(declaration)) {
      declarations.set(call, declaration);
      addToIndex(callsByDeclaration, declaration, call);
    }
  }
  return { assignments, callsByDeclaration, constructors, declarations };
}

export function proxyTarget(node: ts.Node): ts.Expression | undefined {
  if (
    !ts.isNewExpression(node) ||
    !ts.isIdentifier(node.expression) ||
    node.expression.text !== "Proxy"
  ) {
    return undefined;
  }
  return node.arguments?.[0];
}
