import ts from "typescript";
import { d1Expressions } from "./d1-sql";
import { type CallContext, d1Values, invoke, mapCall } from "./d1-values";
import { drizzleWrites, typedScopedTable, type WriteSpec } from "./d1-writes";
import { bodyOf, expressionIndex, member } from "./expressions";
import { sourceError } from "./ownership";
import { calleeName, type SourceProgram } from "./program";
import { repositoryFacets } from "./repository";
import { type TableAccess, tableAccessKey } from "./sql";

const readMethods = new Set([
  "from",
  "join",
  "innerJoin",
  "leftJoin",
  "rightJoin",
  "fullJoin",
  "crossJoin",
]);

function definedIn(declaration: ts.Node | undefined, directory: string): boolean {
  return declaration?.getSourceFile().fileName.includes(directory) === true;
}

export function runtimeType(type: ts.Type, name: string): boolean {
  return (type.isUnionOrIntersection() ? type.types : [type]).some(
    (part) => part.symbol?.name === name || part.aliasSymbol?.name === name,
  );
}

function drizzleSchemaTable(program: SourceProgram, name: string): ts.Expression | undefined {
  const schema = program.files.find((file) => file.fileName.endsWith("/db/src/schema/index.ts"));
  const symbol = schema && program.checker.getSymbolAtLocation(schema);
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
  const values = d1Values(program);
  const expressions = d1Expressions(program, values);
  const scopedAccess = typedScopedTable(program, values);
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
    if (scoped)
      return tables(scoped, context, drizzleWrites(program, values, scoped, call, context, true));

    if (!isDrizzle(declaration)) return;
    const query = member(target.receiver);
    if (query && member(query.receiver)?.name === "query")
      return queryTable(call, query.name, context);
    return tableBuilder(call, target.name, context);
  }

  function queryTable(call: ts.CallExpression, name: string, context: CallContext): TableAccess[] {
    const table = drizzleSchemaTable(program, name);
    if (table) return tables(table, context);
    throw sourceError(call, `cannot resolve Drizzle table db.query.${name}`);
  }

  function tableBuilder(
    call: ts.CallExpression,
    name: string,
    context: CallContext,
  ): TableAccess[] | undefined {
    const [table] = call.arguments;
    if (!table) return;
    const writes = drizzleWrites(program, values, table, call, context);
    return writes.length || readMethods.has(name) ? tables(table, context, writes) : undefined;
  }

  function tables(
    expression: ts.Expression,
    context: CallContext,
    writes: readonly WriteSpec[] = [],
  ): TableAccess[] {
    const names = expressions.table(expression, context);
    if (!names.length) throw sourceError(expression, "cannot resolve Drizzle table");
    return names.flatMap((table): TableAccess[] => {
      if (writes.length) return writes.map((write) => ({ ...write, kind: "writes", table }));
      return /[\s(]/.test(table)
        ? expressions.sql(expression, context)
        : [{ kind: "reads", table }];
    });
  }

  return { d1Statement, drizzleCall, sqlTag, expressions, scopedAccess };
}

export function d1Access(
  program: SourceProgram,
  repoDirectory = "/packages/db/src/repo/",
  index = expressionIndex(program),
) {
  const { checker, symbolOf } = program;
  const values = d1Values(program);
  const facetMethod = repositoryFacets(program, repoDirectory, index);
  const summaries = new Map<ts.SignatureDeclaration, TableAccess[]>();
  const nodes = new Map<ts.SignatureDeclaration, ts.Node[]>();

  function isRepo(declaration: ts.Node | undefined): boolean {
    return definedIn(declaration, repoDirectory);
  }

  const { d1Statement, drizzleCall, sqlTag, expressions, scopedAccess } = tableOperations(
    program,
    isRepo,
  );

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
    return [...new Map(operations.map((access) => [tableAccessKey(access), access])).values()];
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
      scopedAccess(call, resolved, context) ??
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

  function summarize(
    call: ts.CallExpression,
    declaration: ts.SignatureDeclaration,
    type?: ts.Type,
  ): TableAccess[] | undefined {
    const scoped = scopedAccess(call, declaration, new Map(), type);
    if (scoped) return scoped;
    if (!isRepo(declaration) || !bodyOf(declaration)) return;
    const cached = summaries.get(declaration);
    if (cached) return cached;
    const summary = describe(declaration, new Map(), new Set());
    summaries.set(declaration, summary);
    return summary;
  }

  function facade(call: ts.CallExpression) {
    const actual = checker.getResolvedSignature(call)?.declaration;
    if (actual && ts.isFunctionLike(actual) && isRepo(actual)) {
      const direct = summarize(call, actual);
      if (direct) return direct.map((access) => ({ access, site: call }));
    }
    const origins = facetMethod(call);
    if (!origins.length) return;
    return origins.flatMap(({ declaration, type, site }) => {
      const summary = summarize(call, declaration, type);
      if (!summary) throw sourceError(call, "cannot summarize D1 Repository method");
      return summary.map((access) => ({ access, site }));
    });
  }

  return {
    isRepo,
    facade,
    raw: (call: ts.CallExpression) => d1Statement(call, new Map()),
  };
}
