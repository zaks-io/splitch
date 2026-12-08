import ts from "typescript";
import type { CallContext, d1Values, Value } from "./d1-values";
import { member } from "./expressions";
import { type SourceProgram, visit } from "./program";
import type { TableAccess, TableWrite } from "./sql";

export type WriteSpec = Pick<TableWrite, "event" | "columns">;
type Values = ReturnType<typeof d1Values>;

function literalName(type: ts.Type, node: ts.Node, checker: ts.TypeChecker) {
  const details = type.getProperty("_");
  const name = details && checker.getTypeOfSymbolAtLocation(details, node).getProperty("name");
  const value = name && checker.getTypeOfSymbolAtLocation(name, node);
  return value?.isStringLiteral() ? value.value : undefined;
}

function isAssigned(node: ts.Node): boolean {
  const { parent } = node;
  return (
    ts.isBinaryExpression(parent) &&
    parent.left === node &&
    parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  );
}

/** `patch.key = value`, `delete patch.key`, or `Object.assign(patch, ...)`. */
function extendsObject(reference: ts.Identifier): boolean {
  const { parent } = reference;
  if (ts.isCallExpression(parent))
    return parent.arguments[0] === reference && parent.expression.getText() === "Object.assign";
  const member =
    (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
    parent.expression === reference;
  return member && (isAssigned(parent) || ts.isDeleteExpression(parent.parent));
}

/**
 * A patch is often declared as a literal and then filled in (`patch.enabled = ...`,
 * `Object.assign(patch, ...)`), so the literal alone would hide columns that an `UPDATE OF`
 * trigger listens to. Such a payload counts as setting any column.
 */
function extendedAfterDeclaration(literal: ts.ObjectLiteralExpression, checker: ts.TypeChecker) {
  const declaration = literal.parent;
  if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) return false;
  const symbol = checker.getSymbolAtLocation(declaration.name);
  let extended = false;
  visit(literal.getSourceFile(), (node) => {
    if (extended || !ts.isIdentifier(node) || node === declaration.name) return;
    extended = checker.getSymbolAtLocation(node) === symbol && extendsObject(node);
  });
  return extended;
}

function literalKeys(
  { expression, context }: Value,
  values: Values,
  checker: ts.TypeChecker,
  seen: Set<ts.Expression>,
): string[] | undefined {
  if (!ts.isObjectLiteralExpression(expression) || seen.has(expression)) return undefined;
  if (extendedAfterDeclaration(expression, checker)) return undefined;
  const active = new Set(seen).add(expression);
  const keys: string[] = [];
  for (const field of expression.properties) {
    const names = fieldKeys(field, context, values, checker, active);
    if (!names) return undefined;
    keys.push(...names);
  }
  return keys;
}

function propertyKeys(
  input: Value,
  values: Values,
  checker: ts.TypeChecker,
  seen = new Set<ts.Expression>(),
) {
  const candidates = values.selected(input);
  if (!candidates.length) return undefined;
  const keys: string[] = [];
  for (const candidate of candidates) {
    const names = literalKeys(candidate, values, checker, seen);
    if (!names) return undefined;
    keys.push(...names);
  }
  return [...new Set(keys)];
}

function fieldKeys(
  field: ts.ObjectLiteralElementLike,
  context: CallContext,
  values: Values,
  checker: ts.TypeChecker,
  active: Set<ts.Expression>,
): string[] | undefined {
  if (ts.isSpreadAssignment(field))
    return propertyKeys({ expression: field.expression, context }, values, checker, active);
  return ts.isIdentifier(field.name) || ts.isStringLiteralLike(field.name)
    ? [field.name.text]
    : undefined;
}

function sqlColumns(
  table: ts.Type,
  input: Value | undefined,
  values: Values,
  { checker }: SourceProgram,
): string[] | undefined {
  const keys = input && propertyKeys(input, values, checker);
  if (!input || !keys) return;
  const names: string[] = [];
  for (const key of keys) {
    const column = table.getProperty(key);
    const type = column && checker.getTypeOfSymbolAtLocation(column, input.expression);
    const name = type && literalName(type, input.expression, checker);
    if (name === undefined) return;
    names.push(name);
  }
  return names;
}

function writeEvent(name: string | undefined): WriteSpec["event"] | undefined {
  if (name === "insert" || name === "update" || name === "delete") return name;
  return name === "remove" ? "delete" : undefined;
}

function chainNext(call: ts.CallExpression) {
  const access =
    ts.isPropertyAccessExpression(call.parent) || ts.isElementAccessExpression(call.parent)
      ? member(call.parent)
      : undefined;
  const next = access && call.parent.parent;
  if (
    access?.receiver === call &&
    next &&
    ts.isCallExpression(next) &&
    next.expression === call.parent
  ) {
    return { name: access.name, call: next };
  }
  return undefined;
}

function setArgument(
  call: ts.CallExpression,
  method: string,
  values: Values,
  context: CallContext,
) {
  for (let next = chainNext(call); next; next = chainNext(next.call)) {
    if (next.name !== method) continue;
    const [expression] = next.call.arguments;
    if (!expression) return;
    if (method === "set") return [{ expression, context }];
    const payloads = values.selected({ expression, context }, ["set"]);
    return payloads.length ? payloads : [undefined];
  }
  return undefined;
}

export function drizzleWrites(
  program: SourceProgram,
  values: Values,
  table: ts.Expression,
  call: ts.CallExpression,
  context: CallContext,
  scoped = false,
): WriteSpec[] {
  const event = writeEvent(member(call.expression)?.name);
  if (!event) return [];
  const type = program.checker.getTypeAtLocation(table);
  if (event === "update") {
    const expression = scoped ? call.arguments[1] : undefined;
    const [set] = expression
      ? [{ expression, context }]
      : (setArgument(call, "set", values, context) ?? []);
    return [{ event, columns: sqlColumns(type, set, values, program) }];
  }
  const upsert =
    event === "insert" && !scoped && setArgument(call, "onConflictDoUpdate", values, context);
  return [
    { event },
    ...(upsert || []).map(
      (set): WriteSpec => ({ event: "update", columns: sqlColumns(type, set, values, program) }),
    ),
  ];
}

export function typedScopedTable(program: SourceProgram, values: Values) {
  const { checker } = program;
  return (
    call: ts.CallExpression,
    declaration: ts.Node | undefined,
    context: CallContext,
    receiverType?: ts.Type,
  ): TableAccess[] | undefined => {
    if (!declaration?.getSourceFile().fileName.endsWith("/scoped-table.ts")) return;
    const target = member(call.expression);
    if (!target) return;
    const event = writeEvent(target.name);
    const payload = call.arguments[1];
    const type = receiverType ?? checker.getTypeAtLocation(target.receiver);
    const parts = type.isIntersection() ? [type, ...type.types] : [type];
    const schemas = parts.flatMap((part) => part.aliasTypeArguments ?? []);
    const accesses = schemas.flatMap((schema): TableAccess[] => {
      const table = literalName(schema, target.receiver, checker);
      if (!table) return [];
      if (!event) return [{ kind: "reads", table }];
      const columns =
        event === "update"
          ? sqlColumns(schema, payload && { expression: payload, context }, values, program)
          : undefined;
      return [{ kind: "writes", table, event, columns }];
    });
    return accesses.length ? accesses : undefined;
  };
}
