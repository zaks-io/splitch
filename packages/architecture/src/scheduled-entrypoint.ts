import ts from "typescript";

export const schedulerName = "runControlPlaneScheduled";

export function isNamed(node: ts.Node | undefined, name: string): boolean {
  return node !== undefined && ts.isIdentifier(node) && node.text === name;
}

function declarations(statements: ts.NodeArray<ts.Statement>): ts.VariableDeclaration[] {
  return statements
    .filter(ts.isVariableStatement)
    .flatMap(({ declarationList }) => [...declarationList.declarations]);
}

function exportedHandler(source: ts.SourceFile): ts.ObjectLiteralExpression {
  const exported = source.statements.find(ts.isExportAssignment)?.expression;
  const wrapped =
    exported && ts.isCallExpression(exported) && isNamed(exported.expression, "wrapWorkerHandler")
      ? exported.arguments[0]
      : undefined;
  const handler =
    wrapped && ts.isIdentifier(wrapped)
      ? declarations(source.statements).find(({ name }) => isNamed(name, wrapped.text))?.initializer
      : undefined;
  const object = handler && ts.isSatisfiesExpression(handler) ? handler.expression : handler;
  if (!object || !ts.isObjectLiteralExpression(object)) {
    throw new Error("index.ts: cannot find the exported Worker handler object");
  }
  return object;
}

export function assertScheduledDelegation(sourceText: string): void {
  const source = ts.createSourceFile("index.ts", sourceText, ts.ScriptTarget.Latest, true);
  const object = exportedHandler(source);
  const scheduled = object.properties.find((property) => isNamed(property.name, "scheduled"));
  if (!scheduled || !ts.isMethodDeclaration(scheduled) || !scheduled.body) {
    throw new Error("index.ts: cannot find the exported scheduled() method");
  }
  const [statement] = scheduled.body.statements;
  const call = statement && ts.isExpressionStatement(statement) ? statement.expression : undefined;
  if (
    scheduled.body.statements.length !== 1 ||
    !call ||
    !ts.isCallExpression(call) ||
    !isNamed(call.expression, schedulerName) ||
    scheduled.parameters.length !== 3 ||
    call.arguments.length !== 3 ||
    !scheduled.parameters.every(
      ({ name }, index) => ts.isIdentifier(name) && isNamed(call.arguments[index], name.text),
    )
  ) {
    throw new Error(`index.ts: scheduled() must only forward its arguments to ${schedulerName}`);
  }
}
