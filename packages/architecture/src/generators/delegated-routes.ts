import { readFileSync } from "node:fs";
import ts from "typescript";
import type { ApiRouteContract } from "../../../contracts/src/openapi-route";
import { routeOwners } from "../../../contracts/src/route-contract";
import { getRoute, routesDelegatedTo } from "../../../contracts/src/route-registry";
import type { DeployedWorker } from "../conformance/wrangler";

function calls(node: ts.Node, name: string): ts.CallExpression[] {
  const found: ts.CallExpression[] = [];
  function visit(child: ts.Node) {
    if (ts.isCallExpression(child) && child.expression.getText() === name) found.push(child);
    ts.forEachChild(child, visit);
  }
  visit(node);
  return found;
}

function initializers(source: ts.SourceFile) {
  return new Map(
    source.statements
      .filter(ts.isVariableStatement)
      .flatMap(({ declarationList }) =>
        declarationList.declarations.flatMap(({ name, initializer }) =>
          ts.isIdentifier(name) && initializer ? [[name.text, initializer] as const] : [],
        ),
      ),
  );
}

function route(id: string): ApiRouteContract {
  const found = getRoute(id);
  if (!found) throw new Error(`Unknown allowlisted operation ${id}`);
  return found;
}

function matchesFilter(test: ts.Expression, parameter: string, item: ApiRouteContract): boolean {
  if (!ts.isBinaryExpression(test))
    throw new Error(`Unsupported delegated route predicate: ${test.getText()}`);
  const { left, operatorToken, right } = test;
  if (operatorToken.kind === ts.SyntaxKind.BarBarToken) {
    return matchesFilter(left, parameter, item) || matchesFilter(right, parameter, item);
  }
  if (
    operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
    ts.isPropertyAccessExpression(left) &&
    left.expression.getText() === parameter &&
    ts.isStringLiteral(right) &&
    (left.name.text === "auth" || left.name.text === "operationId")
  ) {
    return item[left.name.text] === right.text;
  }
  throw new Error(`Unsupported delegated route predicate: ${test.getText()}`);
}

function delegatedCall(call: ts.CallExpression): ApiRouteContract[] | undefined {
  const [arg] = call.arguments;
  if (call.expression.getText() === "getRoute" && arg && ts.isStringLiteral(arg)) {
    return [route(arg.text)];
  }
  if (call.expression.getText() !== "routesDelegatedTo" || !arg || !ts.isStringLiteral(arg)) {
    return undefined;
  }
  const owner = routeOwners.find((owner) => owner === arg.text);
  if (!owner) throw new Error(`Unknown route owner ${arg.text}`);
  return [...routesDelegatedTo(owner)];
}

function mappedRoutes(array: ts.Expression, mapper: ts.Node | undefined) {
  if (!mapper || !ts.isArrowFunction(mapper)) return undefined;
  const [lookup] = calls(mapper, "getRoute");
  const parameter = mapper.parameters[0];
  if (!lookup || !parameter || lookup.arguments[0]?.getText() !== parameter.name.getText()) {
    return undefined;
  }
  array = ts.isAsExpression(array) ? array.expression : array;
  if (!ts.isArrayLiteralExpression(array)) return undefined;
  return array.elements.map((element) => {
    if (!ts.isStringLiteral(element))
      throw new Error(`Expected an operation id: ${element.getText()}`);
    return route(element.text);
  });
}

/** Read the allowlist expressions without loading the Worker or its runtime bindings. */
function allowlist(initializer: ReturnType<typeof initializers>) {
  function value(expression: ts.Expression) {
    return ts.isIdentifier(expression) ? initializer.get(expression.text) : expression;
  }

  function resolve(expression: ts.Expression | undefined): ApiRouteContract[] {
    const routes = readExpression(expression);
    if (routes) return routes;
    throw new Error(
      `Cannot read delegated route allowlist ${expression?.getText() ?? "(missing)"}`,
    );
  }

  function readExpression(expression: ts.Expression | undefined): ApiRouteContract[] | undefined {
    if (!expression) return undefined;
    if (ts.isIdentifier(expression)) return resolve(value(expression));
    if (ts.isArrayLiteralExpression(expression)) {
      return expression.elements.flatMap((element) =>
        resolve(ts.isSpreadElement(element) ? element.expression : element),
      );
    }
    if (ts.isCallExpression(expression))
      return delegatedCall(expression) ?? routeArrayCall(expression);
    return undefined;
  }

  function filteredRoutes(array: ts.Expression, callback: ts.Node | undefined) {
    if (!callback || !ts.isArrowFunction(callback)) return undefined;
    const {
      body,
      parameters: [parameter],
    } = callback;
    if (!parameter || ts.isBlock(body)) return undefined;
    return resolve(array).filter((item) => matchesFilter(body, parameter.name.getText(), item));
  }

  function routeArrayCall({ expression, arguments: [callback] }: ts.CallExpression) {
    if (!ts.isPropertyAccessExpression(expression)) return undefined;
    const array = value(expression.expression);
    if (!array) return undefined;
    if (expression.name.text === "map") return mappedRoutes(array, callback);
    if (expression.name.text === "filter") return filteredRoutes(array, callback);
    return undefined;
  }

  return resolve;
}

export function delegatedAllowlists(worker: DeployedWorker): Map<string, ApiRouteContract[]> {
  const source = ts.createSourceFile(
    worker.main,
    readFileSync(worker.main, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const values = initializers(source);
  const resolve = allowlist(values);
  const found = new Map<string, ApiRouteContract[]>();
  for (const declaration of source.statements.filter(ts.isClassDeclaration)) {
    const entrypoint = declaration.name?.text;
    if (!entrypoint) continue;
    const [wrap] = calls(declaration, "wrapWorkerHandler");
    const handler = values.get(wrap?.arguments[0]?.getText() ?? "");
    if (!handler) continue;
    const identity = calls(handler, "delegatedIdentityFor");
    if (identity.length === 0) continue;
    if (identity.length !== 1)
      throw new Error(`${worker.worker} ${entrypoint} has multiple delegated allowlists`);
    found.set(entrypoint, resolve(identity[0]?.arguments[1]));
  }
  return found;
}
