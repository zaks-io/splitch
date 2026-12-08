import ts from "typescript";
import { d1Expressions } from "./d1-sql";
import { type CallContext, d1Values, invoke, mapCall } from "./d1-values";
import { bodyOf, member } from "./expressions";
import { sourceError } from "./ownership";
import { calleeName, type SourceProgram } from "./program";
import { repositoryFacets } from "./repository";
import type { TableAccess } from "./sql";

const writeMethods = new Set(["insert", "update", "delete"]);
const readMethods = new Set([
  "from",
  "join",
  "innerJoin",
  "leftJoin",
  "rightJoin",
  "fullJoin",
  "crossJoin",
]);
const scopedWrites = new Set(["insert", "update", "remove"]);

function scopedKind(name: string): TableAccess["kind"] {
  return scopedWrites.has(name) ? "writes" : "reads";
}

function definedIn(declaration: ts.Node | undefined, directory: string): boolean {
  return declaration?.getSourceFile().fileName.includes(directory) === true;
}

export function runtimeType(type: ts.Type, name: string): boolean {
  return (type.isUnionOrIntersection() ? type.types : [type]).some(
    (part) => part.symbol?.name === name || part.aliasSymbol?.name === name,
  );
}

function scopedTypeTables(type: ts.Type, node: ts.Node, checker: ts.TypeChecker): string[] {
  const types = type.isIntersection() ? [type, ...type.types] : [type];
  return types.flatMap((entry) => {
    const args = entry.aliasTypeArguments ?? [];
    return args.flatMap((table) => {
      const config = table.getProperty("_");
      if (!config) return [];
      const name = checker.getTypeOfSymbolAtLocation(config, node).getProperty("name");
      const value = name && checker.getTypeOfSymbolAtLocation(name, node);
      return value?.isStringLiteral() ? [value.value] : [];
    });
  });
}

function typedScopedTable(
  program: SourceProgram,
  call: ts.CallExpression,
  declaration: ts.Node | undefined,
): TableAccess[] | undefined {
  if (!definedIn(declaration, "/scoped-table.ts")) return;
  const target = member(call.expression);
  if (!target) return;
  const kind = scopedKind(target.name);
  const type = program.checker.getTypeAtLocation(target.receiver);
  const names = scopedTypeTables(type, target.receiver, program.checker);
  return names.length ? [...new Set(names)].map((table) => ({ kind, table })) : undefined;
}

function drizzleSchemaTable(program: SourceProgram, name: string): ts.Expression | undefined {
  const schema = program.files.find((file) => file.fileName.endsWith("/db/src/schema/index.ts"));
  const symbol = schema && program.symbolOf(schema);
  if (!symbol) return;
  const exported = program.checker.getExportsOfModule(symbol).find((entry) => entry.name === name);
  if (!exported) return;
  const declaration = (
    exported.flags & ts.SymbolFlags.Alias ? program.checker.getAliasedSymbol(exported) : exported
  ).valueDeclaration;
  return declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
}

function tableOperations(program: SourceProgram, isRepo: (node: ts.Node | undefined) => boolean) {
  const { checker, symbolOf } = program;
  const expressions = d1Expressions(program, d1Values(program));
  function isDrizzle(declaration: ts.Node | undefined): boolean {
    return definedIn(declaration, "/drizzle-orm/");
  }

  function sqlTag(node: ts.TaggedTemplateExpression): boolean {
    return symbolOf(node.tag)?.declarations?.some(isDrizzle) === true;
  }

  function d1Statement(call: ts.CallExpression, context: CallContext): TableAccess[] | undefined {
    const target = member(call.expression);
    if (!target || !["prepare", "exec", "batch"].includes(target.name)) return;
    if (!runtimeType(checker.getTypeAtLocation(target.receiver), "D1Database")) return;
    // Statements passed to batch are already counted at their prepare calls.
    if (target.name === "batch") return [];
    const [query] = call.arguments;
    if (!query) throw sourceError(call, "missing D1 SQL statement");
    return expressions.sql(query, context);
  }

  function scopedTable(expression: ts.Expression): ts.Expression | undefined {
    const declaration = symbolOf(expression)?.valueDeclaration;
    const value = declaration && ts.isVariableDeclaration(declaration) && declaration.initializer;
    return value &&
      ts.isCallExpression(value) &&
      calleeName(value.expression) === "scopedTable" &&
      symbolOf(value.expression)?.declarations?.some(isRepo)
      ? value.arguments[1]
      : undefined;
  }

  function drizzleCall(
    call: ts.CallExpression,
    context: CallContext,
    declaration: ts.Node | undefined,
  ): TableAccess[] | undefined {
    const target = member(call.expression);
    if (!target) return;
    const scoped = scopedTable(target.receiver);
    if (scoped) return tables(scopedKind(target.name), scoped, context);

    if (!isDrizzle(declaration)) return;
    const query = member(target.receiver);
    if (query && member(query.receiver)?.name === "query")
      return queryTable(call, query.name, context);
    return tableBuilder(call, target.name, context);
  }

  function queryTable(call: ts.CallExpression, name: string, context: CallContext): TableAccess[] {
    const table = drizzleSchemaTable(program, name);
    if (table) return tables("reads", table, context);
    throw sourceError(call, `cannot resolve Drizzle table db.query.${name}`);
  }

  function tableBuilder(
    call: ts.CallExpression,
    name: string,
    context: CallContext,
  ): TableAccess[] | undefined {
    const [table] = call.arguments;
    if (!table) return;
    if (writeMethods.has(name)) return tables("writes", table, context);
    return readMethods.has(name) ? tables("reads", table, context) : undefined;
  }

  function tables(
    kind: TableAccess["kind"],
    expression: ts.Expression,
    context: CallContext,
  ): TableAccess[] {
    const names = expressions.table(expression, context);
    if (!names.length) throw sourceError(expression, "cannot resolve Drizzle table");
    return names.flatMap((name) => {
      const nested = kind === "reads" && /[\s(]/.test(name);
      return nested ? expressions.sql(expression, context) : [{ kind, table: name }];
    });
  }

  return { d1Statement, drizzleCall, sqlTag, expressions };
}

export function d1Access(program: SourceProgram, repoDirectory = "/packages/db/src/repo/") {
  const { checker, symbolOf } = program;
  const values = d1Values(program);
  const facetMethod = repositoryFacets(program, repoDirectory);
  const summaries = new Map<ts.SignatureDeclaration, TableAccess[]>();
  const nodes = new Map<ts.SignatureDeclaration, ts.Node[]>();

  function isRepo(declaration: ts.Node | undefined): boolean {
    return definedIn(declaration, repoDirectory);
  }

  const { d1Statement, drizzleCall, sqlTag, expressions } = tableOperations(program, isRepo);

  function localNodes(fn: ts.SignatureDeclaration): ts.Node[] {
    const cached = nodes.get(fn);
    if (cached) return cached;
    const body = bodyOf(fn);
    const found: ts.Node[] = [];
    function visitBody(node: ts.Node): void {
      if (ts.isFunctionLike(node)) return;
      if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) found.push(node);
      ts.forEachChild(node, visitBody);
    }
    if (body) visitBody(body);
    nodes.set(fn, found);
    return found;
  }

  function describe(
    fn: ts.SignatureDeclaration,
    context: CallContext,
    path: Set<ts.SignatureDeclaration>,
  ): TableAccess[] {
    if (path.has(fn)) return [];
    const next = new Set(path).add(fn);
    const operations = localNodes(fn).flatMap((node) => inspect(node, context, next));
    return [
      ...new Map(operations.map((access) => [`${access.kind}:${access.table}`, access])).values(),
    ];
  }

  function inspect(
    node: ts.Node,
    context: CallContext,
    visited: Set<ts.SignatureDeclaration>,
  ): TableAccess[] {
    try {
      if (ts.isCallExpression(node)) return callAccess(node, context, visited);
      if (ts.isTaggedTemplateExpression(node) && sqlTag(node))
        return expressions.sql(node.template, context);
      return [];
    } catch (error) {
      throw sourceError(node, error instanceof Error ? error.message : String(error));
    }
  }

  function callAccess(
    call: ts.CallExpression,
    context: CallContext,
    path: Set<ts.SignatureDeclaration>,
  ): TableAccess[] {
    const resolved = checker.getResolvedSignature(call)?.declaration;
    const direct =
      d1Statement(call, context) ??
      typedScopedTable(program, call, resolved) ??
      drizzleCall(call, context, resolved);
    if (direct) return direct;
    if (resolved && ts.isFunctionLike(resolved) && isRepo(resolved) && bodyOf(resolved)) {
      return describe(
        resolved,
        invoke(
          resolved,
          call.arguments.map((expression) => ({ expression, context })),
          context,
        ),
        path,
      );
    }
    const mapping = mapCall(call);
    const items = mapping && values.items({ expression: mapping.receiver, context });
    if (mapping && items?.length) {
      return items.flatMap((item) =>
        describe(mapping.fn, invoke(mapping.fn, [item], context), path),
      );
    }
    const selected = values.selected({ expression: call.expression, context });
    const indirect = selected.flatMap(({ expression, context: scope }) => {
      const fn =
        ts.isArrowFunction(expression) || ts.isFunctionExpression(expression)
          ? expression
          : symbolOf(expression)?.valueDeclaration;
      return fn && ts.isFunctionLike(fn) && isRepo(fn) && bodyOf(fn)
        ? describe(
            fn,
            invoke(
              fn,
              call.arguments.map((expression) => ({ expression, context })),
              scope,
            ),
            path,
          )
        : [];
    });
    const callbacks = call.arguments.filter(
      (arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg),
    );
    return [...indirect, ...callbacks.flatMap((fn) => describe(fn, context, path))];
  }

  function facade(call: ts.CallExpression): TableAccess[] | undefined {
    const actual = checker.getResolvedSignature(call)?.declaration;
    const declaration = isRepo(actual) ? actual : facetMethod(call);
    const scoped = typedScopedTable(program, call, declaration);
    if (scoped) return scoped;
    if (
      !declaration ||
      !ts.isFunctionLike(declaration) ||
      !isRepo(declaration) ||
      !bodyOf(declaration)
    )
      return;
    if (summaries.has(declaration)) return summaries.get(declaration);
    const summary = describe(declaration, new Map(), new Set());
    summaries.set(declaration, summary);
    return summary;
  }

  return {
    isRepo,
    facade,
    raw(call: ts.CallExpression) {
      try {
        return d1Statement(call, new Map());
      } catch (error) {
        throw sourceError(call, error instanceof Error ? error.message : String(error));
      }
    },
  };
}
