import ts from "typescript";
import { callableName, type sourceProgram } from "./tinybird-access-program";

type Program = ReturnType<typeof sourceProgram>;
export type Target = string | ts.Expression;
export type AccessKind = "reads" | "writes" | "calls" | "deletes";

export interface SourceAccess {
  path: string;
  name: string;
  kind: AccessKind;
  caller?: string;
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

export function parameter(
  value: Target,
  checker: ts.TypeChecker,
): ts.ParameterDeclaration | undefined {
  if (typeof value === "string" || !ts.isIdentifier(value)) return;
  const declaration = checker.getSymbolAtLocation(value)?.valueDeclaration;
  return declaration && ts.isParameter(declaration) ? declaration : undefined;
}

export function literalValues(value: Target, checker: ts.TypeChecker): string[] {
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
  caller?: string;
}

export function traceTargets(
  site: ts.Node,
  targets: Targets,
  description: string,
  { checker, uses }: Program,
  isLinked: (path: string, caller?: string) => boolean,
  direct: boolean,
): TracedTarget[] {
  const origin = site.getSourceFile().fileName;

  function fromReference(reference: ts.Node, names: ResolvedNames | undefined): TracedTarget {
    const path = reference.getSourceFile().fileName;
    const wrapper = enclosingFunction(reference);
    const caller = wrapper && callableName(wrapper)?.getText();
    if (!isLinked(path, caller)) {
      throw sourceError(reference, `no linked component for Tinybird ${description} reference`);
    }
    if (!names) throw sourceError(reference, `cannot resolve Tinybird ${description}`);
    return { path, names, caller };
  }

  function fromCall(
    call: ts.CallExpression,
    fn: ts.SignatureDeclaration,
    values: Targets,
    attribution: Pick<TracedTarget, "path" | "caller">,
    visited: ReadonlySet<ts.CallExpression>,
  ): TracedTarget[] {
    const args = bindArguments(values, fn, call, checker, description);
    const path = call.getSourceFile().fileName;
    const wrapper = enclosingFunction(call);
    const attributed =
      attribution.path === origin && path !== origin
        ? { path, caller: wrapper && callableName(wrapper)?.getText() }
        : attribution;
    const names = resolveNames(args, checker);
    if (names && path !== fn.getSourceFile().fileName) return [{ ...attributed, names }];
    return trace(wrapper, args, attributed, new Set([...visited, call]));
  }

  function trace(
    fn: ts.SignatureDeclaration | undefined,
    values: Targets,
    attribution: Pick<TracedTarget, "path" | "caller">,
    visited: ReadonlySet<ts.CallExpression>,
  ): TracedTarget[] {
    const names = resolveNames(values, checker);
    if (!fn) return [{ ...attribution, names: names ?? unresolved() }];
    const { calls, references } = uses(fn);
    const ownCalls = calls.filter((call) => !visited.has(call));
    if (ownCalls.length || references.length) {
      return [
        ...ownCalls.flatMap((call) => fromCall(call, fn, values, attribution, visited)),
        ...references.map((reference) => fromReference(reference, names)),
      ];
    }
    if (names && callableName(fn) && isLinked(attribution.path, attribution.caller)) {
      return [{ ...attribution, names }];
    }
    return trace(enclosingFunction(fn), values, attribution, visited);
  }

  function unresolved(): never {
    throw sourceError(site, `cannot resolve Tinybird ${description}`);
  }

  // A literal or union at a pipe transport call identifies the consumer directly. Its enclosing
  // callable still scopes the attribution, so a component linked as `file.ts#load` owns it.
  const enclosing = enclosingFunction(site);
  if (direct && resolveNames(targets, checker) !== undefined) {
    const caller = enclosing && callableName(enclosing)?.getText();
    return trace(undefined, targets, { path: origin, caller }, new Set());
  }
  return trace(enclosing, targets, { path: origin }, new Set());
}
