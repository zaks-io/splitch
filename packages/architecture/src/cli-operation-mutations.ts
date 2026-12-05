import ts from "typescript";

function isAssignment(node: ts.Node): node is ts.BinaryExpression {
  return (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  );
}

function assignedTargets(node: ts.Node): ts.Expression[] {
  if (isAssignment(node)) return [node.left];
  if (
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
    (node.operator === ts.SyntaxKind.PlusPlusToken ||
      node.operator === ts.SyntaxKind.MinusMinusToken)
  ) {
    return [node.operand];
  }
  if (ts.isCallExpression(node) && node.expression.getText() === "Object.assign") {
    return node.arguments.slice(0, 1);
  }
  return [];
}

function assignedSymbols(target: ts.Expression, checker: ts.TypeChecker): ts.Symbol[] {
  let root: ts.Node = target;
  while (
    ts.isPropertyAccessExpression(root) ||
    ts.isElementAccessExpression(root) ||
    ts.isParenthesizedExpression(root) ||
    ts.isNonNullExpression(root) ||
    ts.isAsExpression(root)
  ) {
    root = root.expression;
  }
  if (ts.isIdentifier(root)) {
    const symbol = checker.getSymbolAtLocation(root);
    return symbol ? [symbol] : [];
  }
  // Destructuring assignment: every name it writes.
  const symbols: ts.Symbol[] = [];
  root.forEachChild(function visit(child) {
    const symbol = ts.isShorthandPropertyAssignment(child)
      ? checker.getShorthandAssignmentValueSymbol(child)
      : ts.isIdentifier(child) && !ts.isPropertyAssignment(child.parent)
        ? checker.getSymbolAtLocation(child)
        : undefined;
    if (symbol) symbols.push(symbol);
    child.forEachChild(visit);
  });
  return symbols;
}

/** Symbols written after their declaration anywhere in the traced sources. */
export function mutatedSymbols(
  files: Iterable<ts.SourceFile>,
  checker: ts.TypeChecker,
): Set<ts.Symbol> {
  const mutated = new Set<ts.Symbol>();
  for (const file of files) {
    file.forEachChild(function visit(node) {
      for (const target of assignedTargets(node)) {
        for (const symbol of assignedSymbols(target, checker)) mutated.add(symbol);
      }
      node.forEachChild(visit);
    });
  }
  return mutated;
}
