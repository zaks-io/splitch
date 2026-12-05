import ts from "typescript";
import { type ModelElement, metadataList } from "./model";

const scheduler = "runControlPlaneScheduled";
const scheduledJobs = "splitch.control-plane-api.scheduled-jobs";

function isNamed(node: ts.Node | undefined, name: string): boolean {
  return node !== undefined && ts.isIdentifier(node) && node.text === name;
}

function declarations(statements: ts.NodeArray<ts.Statement>): ts.VariableDeclaration[] {
  return statements
    .filter(ts.isVariableStatement)
    .flatMap(({ declarationList }) => [...declarationList.declarations]);
}

function unsupported(node: ts.Node): never {
  throw new Error(`scheduled.ts: unsupported scheduled job: ${node.getText()}`);
}

function jobCall(expression: ts.Expression | undefined, site: ts.Node): ts.CallExpression {
  if (!expression || !ts.isCallExpression(expression)) unsupported(expression ?? site);
  if (!ts.isIdentifier(expression.expression) && !isMemberAccess(expression.expression)) {
    unsupported(expression.expression);
  }
  return expression;
}

function callbackJob(callback: ts.Expression | undefined, site: ts.Node): ts.CallExpression {
  if (!callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
    unsupported(callback ?? site);
  }
  const { body } = callback;
  if (!ts.isBlock(body)) return jobCall(body, callback);
  const [statement] = body.statements;
  if (body.statements.length !== 1 || !statement || !ts.isReturnStatement(statement)) {
    unsupported(body);
  }
  return jobCall(statement.expression, statement);
}

type MemberAccess = ts.PropertyAccessExpression | ts.ElementAccessExpression;

function isMemberAccess(node: ts.Node): node is MemberAccess {
  return ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
}

function memberName(node: MemberAccess): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text : undefined;
}

function waitUntilJob(call: ts.CallExpression, dueWork: ReadonlySet<string>): ts.CallExpression {
  if (call.arguments.length !== 1) unsupported(call);
  const promise = jobCall(call.arguments[0], call);
  const callee = promise.expression;
  if (!isMemberAccess(callee)) return promise;
  switch (memberName(callee)) {
    case "then":
      if (!dueWork.has(callee.expression.getText())) unsupported(callee);
      if (promise.arguments.length !== 1) unsupported(promise);
      return callbackJob(promise.arguments[0], promise);
    case "catch":
    case "finally":
      return unsupported(callee);
    default:
      return promise;
  }
}

function registration(node: ts.Node, contextName: string): "runIfDue" | "waitUntil" | undefined {
  if (isNamed(node, "runIfDue")) return "runIfDue";
  if (!isMemberAccess(node) || !isNamed(node.expression, contextName)) return undefined;
  const member = memberName(node);
  if (member === undefined) unsupported(node);
  return member === "waitUntil" ? "waitUntil" : undefined;
}

function registeredJob(
  node: ts.Node,
  kind: "runIfDue" | "waitUntil",
  dueWork: ReadonlySet<string>,
): string {
  const call = node.parent;
  if (!ts.isCallExpression(call) || call.expression !== node) unsupported(node);
  if (kind === "waitUntil") return waitUntilJob(call, dueWork).expression.getText();
  if (call.arguments.length !== 2) unsupported(call);
  return callbackJob(call.arguments[1], call).expression.getText();
}

export function scheduledJobNames(sourceText: string): string[] {
  const source = ts.createSourceFile("scheduled.ts", sourceText, ts.ScriptTarget.Latest, true);
  const handler = source.statements
    .filter(ts.isFunctionDeclaration)
    .find(({ name, body }) => name?.text === scheduler && body !== undefined);
  if (!handler?.body) throw new Error(`scheduled.ts: cannot find ${scheduler}`);
  const context = handler.parameters[2]?.name;
  if (!context || !ts.isIdentifier(context)) unsupported(handler);
  const contextName = context.text;

  const dueWork = new Set(
    declarations(handler.body.statements)
      .filter(
        ({ initializer }) =>
          initializer &&
          ts.isCallExpression(initializer) &&
          isNamed(initializer.expression, "scheduledDueWork"),
      )
      .map(({ name }) => name.getText()),
  );

  const jobs = new Set<string>();
  function visit(node: ts.Node): void {
    // The gate's own waitUntil schedules a generic callback. Its callers name the jobs.
    if (ts.isVariableDeclaration(node) && isNamed(node.name, "runIfDue")) return;
    const kind = registration(node, contextName);
    if (kind) jobs.add(registeredJob(node, kind, dueWork));
    ts.forEachChild(node, visit);
  }
  visit(handler.body);
  return [...jobs];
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
    !isNamed(call.expression, scheduler) ||
    scheduled.parameters.length !== 3 ||
    call.arguments.length !== 3 ||
    !scheduled.parameters.every(
      ({ name }, index) => ts.isIdentifier(name) && isNamed(call.arguments[index], name.text),
    )
  ) {
    throw new Error(`index.ts: scheduled() must only forward its arguments to ${scheduler}`);
  }
}

export function scheduledJobProblems(
  jobs: readonly string[],
  elements: readonly ModelElement[],
): string[] {
  const component = elements.find(({ fqn }) => fqn === scheduledJobs);
  if (!component) return [`${scheduledJobs}: scheduled jobs component is missing`];
  const modeled = metadataList(component.metadata, "jobs");
  return [
    ...jobs
      .filter((job) => !modeled.includes(job))
      .map((job) => `${scheduledJobs}: ${job} is missing from jobs metadata`),
    ...modeled
      .filter((job) => !jobs.includes(job))
      .map((job) => `${scheduledJobs}: ${scheduler} does not call ${job}`),
  ];
}
