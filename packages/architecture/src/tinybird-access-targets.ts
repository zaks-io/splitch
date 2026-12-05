import ts from "typescript";
import type { sourceProgram } from "./tinybird-access-program";

type Program = ReturnType<typeof sourceProgram>;
export type Target = string | ts.Expression;
export type AccessKind = "reads" | "writes" | "calls" | "deletes";

export interface SourceAccess {
  path: string;
  name: string;
  kind: AccessKind;
}

export function sourceError(node: ts.Node, message: string): Error {
  const file = node.getSourceFile();
  const { line } = file.getLineAndCharacterOfPosition(node.getStart());
  return new Error(`${file.fileName}:${line + 1}: ${message}`);
}

function enclosingFunction(node: ts.Node): ts.SignatureDeclaration | undefined {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) return parent;
  }
  return undefined;
}

function parameter(value: Target, checker: ts.TypeChecker): ts.ParameterDeclaration | undefined {
  if (typeof value === "string" || !ts.isIdentifier(value)) return;
  const declaration = checker.getSymbolAtLocation(value)?.valueDeclaration;
  return declaration && ts.isParameter(declaration) ? declaration : undefined;
}

function literalValues(value: Target, checker: ts.TypeChecker): string[] {
  if (typeof value === "string") return [value];
  if (ts.isStringLiteralLike(value)) return [value.text];
  const type = checker.getTypeAtLocation(value);
  const types = type.isUnion() ? type.types : [type];
  return types.every((type) => type.isStringLiteral()) ? types.map((type) => type.value) : [];
}

type Targets = readonly [target: Target, suffix: Target | undefined];

interface ResolvedNames {
  targets: string[];
  suffixes?: string[];
}

function resolveNames(
  [target, suffix]: Targets,
  checker: ts.TypeChecker,
): ResolvedNames | undefined {
  const targets = literalValues(target, checker);
  const suffixes = suffix !== undefined ? literalValues(suffix, checker) : undefined;
  if (targets.length === 0 || suffixes?.length === 0) return undefined;
  return { targets, suffixes };
}

function bindArguments(
  [target, suffix]: Targets,
  fn: ts.SignatureDeclaration,
  call: ts.CallExpression,
  checker: ts.TypeChecker,
  description: string,
): Targets {
  function bind(value: Target): Target {
    const declaration = parameter(value, checker);
    if (declaration?.parent !== fn) return value;
    const index = fn.parameters.indexOf(declaration);
    const arg = call.arguments[index] ?? declaration.initializer;
    if (!arg) throw sourceError(call, `missing Tinybird ${description} argument`);
    return arg;
  }
  return [bind(target), suffix !== undefined ? bind(suffix) : undefined];
}

interface TracedTarget {
  path: string;
  names: ResolvedNames;
}

export function traceTargets(
  site: ts.Node,
  targets: Targets,
  description: string,
  { checker, callers }: Program,
  isLinked: (path: string) => boolean,
  direct: boolean,
): TracedTarget[] {
  const origin = site.getSourceFile().fileName;

  function fromCall(
    call: ts.CallExpression,
    fn: ts.SignatureDeclaration,
    values: Targets,
    path: string,
    visited: ReadonlySet<ts.CallExpression>,
  ): TracedTarget[] {
    const args = bindArguments(values, fn, call, checker, description);
    const caller = call.getSourceFile().fileName;
    const attributed = path === origin ? caller : path;
    const names = resolveNames(args, checker);
    // Follow the transport's internal calls to a linked file or a different file,
    // whose component the model must account for.
    if (names && (caller !== origin || isLinked(caller))) return [{ path: attributed, names }];
    const unlinkedCaller = caller !== origin && !isLinked(caller);
    return trace(
      enclosingFunction(call),
      args,
      unlinkedCaller ? attributed : path,
      new Set([...visited, call]),
    );
  }

  function trace(
    fn: ts.SignatureDeclaration | undefined,
    values: Targets,
    path: string,
    visited: ReadonlySet<ts.CallExpression>,
  ): TracedTarget[] {
    const ownCalls = fn && callers(fn).filter((call) => !visited.has(call));
    if (fn && ownCalls?.length) {
      return ownCalls.flatMap((call) => fromCall(call, fn, values, path, visited));
    }
    const names = resolveNames(values, checker);
    if (fn && (!names || !isLinked(path))) {
      return trace(enclosingFunction(fn), values, path, visited);
    }
    if (!names) throw sourceError(site, `cannot resolve Tinybird ${description}`);
    return [{ path, names }];
  }

  // A literal or union at a pipe transport call identifies the consumer directly.
  const atCall = direct && resolveNames(targets, checker) !== undefined;
  return trace(atCall ? undefined : enclosingFunction(site), targets, origin, new Set());
}
