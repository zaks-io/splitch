import ts from "typescript";
import { bodyOf, member, returns, strings, unwrap } from "./expressions";
import type { SourceProgram } from "./program";

export interface Value {
  expression: ts.Expression;
  context: CallContext;
}

export type CallContext = ReadonlyMap<ts.ParameterDeclaration, Value>;

export function invoke(
  fn: ts.SignatureDeclaration,
  args: readonly Value[],
  context: CallContext,
): CallContext {
  const bound = new Map(context);
  for (const [index, parameter] of fn.parameters.entries()) {
    const arg = args[index];
    if (arg) bound.set(parameter, arg);
    else if (parameter.initializer)
      bound.set(parameter, { expression: parameter.initializer, context });
  }
  return bound;
}

type Descend = (expression: ts.Expression, path?: readonly string[]) => Value[];

function objectField(
  node: ts.ObjectLiteralElementLike,
  key: string,
  tail: readonly string[],
  descend: Descend,
): Value[] {
  if (ts.isSpreadAssignment(node)) return descend(node.expression);
  if (node.name?.getText().replace(/^["']|["']$/g, "") !== key) return [];
  if (ts.isPropertyAssignment(node)) return descend(node.initializer, tail);
  if (ts.isShorthandPropertyAssignment(node)) return descend(node.name, tail);
  return [];
}

function shapedValue(
  expression: ts.Expression,
  path: readonly string[],
  descend: Descend,
): Value[] | undefined {
  const [key, ...tail] = path;
  if (ts.isConditionalExpression(expression)) {
    return [expression.whenTrue, expression.whenFalse].flatMap((branch) => descend(branch));
  }
  if (key === undefined) return undefined;
  if (ts.isObjectLiteralExpression(expression)) {
    return expression.properties.flatMap((prop) => objectField(prop, key, tail, descend));
  }
  if (ts.isArrayLiteralExpression(expression)) {
    const element = expression.elements[Number(key)];
    return element && !ts.isSpreadElement(element) ? descend(element, tail) : [];
  }
  return undefined;
}

function destructured(declaration: ts.BindingElement, context: CallContext) {
  const pattern = declaration.parent;
  const name = ts.isArrayBindingPattern(pattern)
    ? String(pattern.elements.indexOf(declaration))
    : (declaration.propertyName ?? declaration.name).getText();
  const containing = pattern.parent;
  if (ts.isParameter(containing)) return { name, base: context.get(containing) };
  const expression = ts.isVariableDeclaration(containing) && containing.initializer;
  return { name, base: expression ? { expression, context } : undefined };
}

function initializedValue(declaration: ts.Declaration, context: CallContext): Value | undefined {
  if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
    return { expression: declaration.initializer, context };
  }
  return ts.isParameter(declaration) ? context.get(declaration) : undefined;
}

export function d1Values({ checker, symbolOf }: SourceProgram) {
  function selected(
    value: Value,
    path: readonly string[] = [],
    seen = new Set<ts.Expression>(),
  ): Value[] {
    const expression = unwrap(value.expression);
    const { context } = value;
    if (seen.has(expression)) return [];
    const next = new Set(seen).add(expression);
    const descend: Descend = (expression, keys = path) =>
      selected({ expression, context }, keys, next);

    const shape = shapedValue(expression, path, descend);
    if (shape) return shape;
    const projected = projectedValue(expression, path, context, descend, next);
    if (projected.length) return projected;
    const bound = declarationValue(symbolOf(expression)?.valueDeclaration, path, context, next);
    if (bound) return bound;
    return resolveReturn(expression, context, path, next);
  }

  function resolveReturn(
    expression: ts.Expression,
    context: CallContext,
    path: readonly string[],
    seen: Set<ts.Expression>,
  ): Value[] {
    if (!path.length) return [{ expression, context }];
    if (!ts.isCallExpression(expression)) return [];
    return evaluateCall(expression, context).flatMap((value) => selected(value, path, seen));
  }

  function projectedValue(
    expression: ts.Expression,
    path: readonly string[],
    context: CallContext,
    descend: Descend,
    seen: Set<ts.Expression>,
  ): Value[] {
    const target = member(expression);
    if (target) return descend(target.receiver, [target.name, ...path]);
    if (!ts.isElementAccessExpression(expression)) return [];
    return selected({ expression: expression.argumentExpression, context }, [], seen)
      .flatMap(({ expression }) => strings(expression, checker))
      .flatMap((field) => descend(expression.expression, [field, ...path]));
  }

  function declarationValue(
    declaration: ts.Declaration | undefined,
    path: readonly string[],
    context: CallContext,
    seen: Set<ts.Expression>,
  ): Value[] | undefined {
    if (!declaration) return;
    if (ts.isBindingElement(declaration)) {
      const { name, base } = destructured(declaration, context);
      return base ? selected(base, [name, ...path], seen) : undefined;
    }
    const value = initializedValue(declaration, context);
    return value ? selected(value, path, seen) : undefined;
  }

  function evaluateCall(call: ts.CallExpression, context: CallContext): Value[] {
    const fn = checker.getResolvedSignature(call)?.declaration;
    if (!fn || !ts.isFunctionLike(fn) || !bodyOf(fn)) return [];
    if (fn.parameters.some((param) => context.has(param))) return [];
    const scope = invoke(
      fn,
      call.arguments.map((expression) => ({ expression, context })),
      context,
    );
    return returns(fn).map((expression) => ({ expression, context: scope }));
  }

  function items(value: Value, seen = new Set<ts.Expression>()): Value[] {
    return selected(value).flatMap((value) => arrayItems(value, seen));
  }

  function arrayItems({ expression, context }: Value, seen: Set<ts.Expression>): Value[] {
    if (seen.has(expression)) return [];
    const next = new Set(seen).add(expression);
    if (ts.isArrayLiteralExpression(expression)) {
      return expression.elements.flatMap((item) =>
        ts.isSpreadElement(item)
          ? items({ expression: item.expression, context }, next)
          : [{ expression: item, context }],
      );
    }
    if (!ts.isCallExpression(expression)) return [];
    const mapping = mapCall(expression);
    if (mapping) return mappedItems(mapping, context, next);
    return evaluateCall(expression, context).flatMap((value) => items(value, next));
  }

  function mappedItems(
    mapping: NonNullable<ReturnType<typeof mapCall>>,
    context: CallContext,
    seen: Set<ts.Expression>,
  ): Value[] {
    return items({ expression: mapping.receiver, context }, seen).flatMap((item) => {
      const local = invoke(mapping.fn, [item], context);
      return returns(mapping.fn).flatMap((expression) => selected({ expression, context: local }));
    });
  }

  return { selected, items };
}

export function mapCall(call: ts.CallExpression) {
  const target = member(call.expression);
  const [fn] = call.arguments;
  if (target?.name !== "map" || !fn || (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)))
    return undefined;
  return { receiver: target.receiver, fn };
}
