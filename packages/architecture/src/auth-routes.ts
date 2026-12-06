import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { type ModelElement, metadataList } from "./model";

const authDoor = "splitch.auth-api.public-door";
const methods = new Set(["get", "post", "put", "patch", "delete"]);

/** `METHOD /path` for each route a Hono `app.<method>("/path", …)` call mounts in a source directory. */
export function honoRoutes(directory: string): string[] {
  const files = readdirSync(directory).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".test.ts"),
  );
  const routes: string[] = [];
  for (const file of files) {
    const path = join(directory, file);
    const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
    const visit = (node: ts.Node) => {
      const route = mountedRoute(node);
      if (route) routes.push(route);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return routes;
}

function mountedRoute(node: ts.Node): string | undefined {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
  const { expression: receiver, name } = node.expression;
  const [path] = node.arguments;
  if (!ts.isIdentifier(receiver) || receiver.text !== "app" || !methods.has(name.text)) return;
  if (!path || !ts.isStringLiteral(path)) return;
  return `${name.text.toUpperCase()} ${path.text}`;
}

/** Each mounted route appears in exactly one Auth API route module, and no module lists extras. */
export function authRouteProblems(
  mounted: readonly string[],
  elements: readonly ModelElement[],
): string[] {
  const listed = new Map<string, string[]>();
  for (const { fqn, metadata } of elements) {
    if (!fqn.startsWith(`${authDoor}.`)) continue;
    for (const route of metadataList(metadata, "endpoints")) {
      listed.set(route, [...(listed.get(route) ?? []), fqn]);
    }
  }
  const served = new Set(mounted);
  return [
    ...[...served].flatMap((route) => {
      const modules = listed.get(route) ?? [];
      if (modules.length === 0)
        return [`${route}: the Auth API mounts this route but no route module lists it`];
      return modules.length > 1 ? [`${route}: listed by ${modules.join(", ")}`] : [];
    }),
    ...[...listed]
      .filter(([route]) => !served.has(route))
      .flatMap(([route, modules]) =>
        modules.map((module) => `${route}: ${module} lists a route the Auth API does not mount`),
      ),
  ];
}
