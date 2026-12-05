import ts from "typescript";
import { type ModelElement, metadataList } from "./model";

import { isNamed, schedulerName } from "./scheduled-entrypoint";

const scheduledJobs = "splitch.control-plane-api.scheduled-jobs";

function unsupported(node: ts.Node): never {
  throw new Error(`scheduled.ts: unsupported scheduled job: ${node.getText()}`);
}

function jobCall(expression: ts.Expression | undefined, site: ts.Node): ts.CallExpression {
  if (!expression || !ts.isCallExpression(expression)) unsupported(expression ?? site);
  const callee = expression.expression;
  if (ts.isIdentifier(callee)) return expression;
  if (!isMemberAccess(callee) || memberName(callee) === undefined) unsupported(callee);
  const receiver = callee.expression;
  if (
    isNamed(receiver, "Promise") ||
    (isMemberAccess(receiver) && memberName(receiver) === "Promise")
  )
    unsupported(callee);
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

function checkContext(node: ts.Node, contextName: string, allowed: ReadonlySet<ts.Node>): void {
  if (isNamed(node, contextName) && !allowed.has(node)) {
    const parent = node.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return;
    unsupported(isMemberAccess(parent) ? parent : node);
  }
  ts.forEachChild(node, (child) => checkContext(child, contextName, allowed));
}

function directArguments(call: ts.CallExpression, contextName: string): ts.Node[] {
  return call.arguments.filter((argument) => isNamed(argument, contextName));
}

function checkSetupExpression(node: ts.Node): void {
  if (ts.isCallExpression(node) || ts.isNewExpression(node)) unsupported(node);
  ts.forEachChild(node, checkSetupExpression);
}

function dueCallback(
  chain: ts.Expression | undefined,
  dueWork: ReadonlySet<string>,
  site: ts.Node,
) {
  if (
    !chain ||
    !ts.isCallExpression(chain) ||
    !isMemberAccess(chain.expression) ||
    memberName(chain.expression) !== "then" ||
    !dueWork.has(chain.expression.expression.getText()) ||
    chain.arguments.length !== 1
  )
    unsupported(chain ?? site);
  const [callback] = chain.arguments;
  if (!callback || !ts.isArrowFunction(callback) || callback.parameters.length !== 1) {
    unsupported(chain);
  }
  const { body } = callback;
  if (ts.isBlock(body)) unsupported(body);
  return { body, due: simpleParameter(callback.parameters[0], callback) };
}

function simpleParameter(parameter: ts.ParameterDeclaration | undefined, site: ts.Node): string {
  if (
    !parameter ||
    !ts.isIdentifier(parameter.name) ||
    parameter.initializer ||
    parameter.dotDotDotToken
  ) {
    unsupported(parameter ?? site);
  }
  return parameter.name.text;
}

function gateBranch(expression: ts.Expression) {
  const body = ts.isParenthesizedExpression(expression) ? expression.expression : expression;
  if (ts.isConditionalExpression(body) && isNamed(body.whenFalse, "undefined")) {
    return { condition: body.condition, action: body.whenTrue };
  }
  if (
    ts.isBinaryExpression(body) &&
    body.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
  ) {
    return { condition: body.left, action: body.right };
  }
  return unsupported(body);
}

function assertGateBranch(body: ts.Expression, due: string, job: string, run: string): void {
  const { condition, action } = gateBranch(body);
  if (
    !ts.isElementAccessExpression(condition) ||
    !isNamed(condition.expression, due) ||
    !isNamed(condition.argumentExpression, job) ||
    !ts.isCallExpression(action) ||
    !isNamed(action.expression, run) ||
    action.arguments.length !== 0
  )
    unsupported(body);
}

function checkDueGate(
  node: ts.Expression,
  contextName: string,
  dueWork: ReadonlySet<string>,
): void {
  if (
    !ts.isArrowFunction(node) ||
    node.parameters.length !== 2 ||
    !ts.isCallExpression(node.body)
  ) {
    unsupported(node);
  }
  const call = node.body;
  if (
    !isMemberAccess(call.expression) ||
    registration(call.expression, contextName) !== "waitUntil" ||
    call.arguments.length !== 1
  ) {
    unsupported(call);
  }
  const callback = dueCallback(call.arguments[0], dueWork, call);
  assertGateBranch(
    callback.body,
    callback.due,
    simpleParameter(node.parameters[0], node),
    simpleParameter(node.parameters[1], node),
  );
  checkContext(node, contextName, new Set([call.expression.expression]));
}

function setupDeclaration(statement: ts.VariableStatement) {
  const [declaration] = statement.declarationList.declarations;
  if (
    statement.declarationList.declarations.length !== 1 ||
    !(statement.declarationList.flags & ts.NodeFlags.Const) ||
    !declaration ||
    !ts.isIdentifier(declaration.name) ||
    !declaration.initializer
  )
    unsupported(statement);
  return { name: declaration.name.text, initializer: declaration.initializer };
}

const setupHelpers = new Map([
  ["mode", "integrationDeliveryMode"],
  ["repo", "createRepository"],
]);

function* scheduledStatements(
  statement: ts.Statement,
  contextName: string,
): Generator<ts.Statement> {
  if (ts.isBlock(statement)) {
    for (const child of statement.statements) yield* scheduledStatements(child, contextName);
  } else if (ts.isIfStatement(statement)) {
    checkContext(statement.expression, contextName, new Set());
    checkSetupExpression(statement.expression);
    yield* scheduledStatements(statement.thenStatement, contextName);
    if (statement.elseStatement) yield* scheduledStatements(statement.elseStatement, contextName);
  } else if (!ts.isReturnStatement(statement) || statement.expression) {
    yield statement;
  }
}

export function scheduledJobNames(sourceText: string): string[] {
  const source = ts.createSourceFile("scheduled.ts", sourceText, ts.ScriptTarget.Latest, true);
  const handler = source.statements
    .filter(ts.isFunctionDeclaration)
    .find(({ name, body }) => name?.text === schedulerName && body !== undefined);
  const body = handler?.body;
  if (!body) throw new Error(`scheduled.ts: cannot find ${schedulerName}`);
  const context = handler.parameters[2]?.name;
  if (!context || !ts.isIdentifier(context)) unsupported(handler);
  const contextName = context.text;

  const dueWork = new Set<string>();
  const jobs = new Set<string>();
  function setup(statement: ts.VariableStatement): void {
    if (statement.parent !== body) unsupported(statement);
    const { name, initializer } = setupDeclaration(statement);
    if (name === "runIfDue") {
      checkDueGate(initializer, contextName, dueWork);
      return;
    }
    if (!ts.isCallExpression(initializer)) unsupported(initializer);
    initializer.arguments.forEach(checkSetupExpression);
    if (isNamed(initializer.expression, "scheduledDueWork")) {
      checkContext(initializer, contextName, new Set(directArguments(initializer, contextName)));
      dueWork.add(name);
      return;
    }
    if (setupHelpers.get(name) !== initializer.expression.getText()) unsupported(initializer);
    checkContext(initializer, contextName, new Set());
  }

  function register(call: ts.CallExpression): void {
    const kind = registration(call.expression, contextName);
    const allowed = new Set<ts.Node>();
    let job: ts.CallExpression;
    if (kind === "waitUntil" && isMemberAccess(call.expression)) {
      allowed.add(call.expression.expression);
      job = waitUntilJob(call, dueWork);
    } else if (kind === "runIfDue" && call.arguments.length === 2) {
      job = callbackJob(call.arguments[1], call);
    } else {
      unsupported(call);
    }
    for (const argument of directArguments(job, contextName)) allowed.add(argument);
    checkContext(call, contextName, allowed);
    jobs.add(job.expression.getText());
  }

  for (const statement of scheduledStatements(body, contextName)) {
    if (ts.isVariableStatement(statement)) setup(statement);
    else if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression))
      register(statement.expression);
    else unsupported(statement);
  }

  return [...jobs];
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
      .map((job) => `${scheduledJobs}: ${schedulerName} does not call ${job}`),
  ];
}
