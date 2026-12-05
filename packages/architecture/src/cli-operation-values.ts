import ts from "typescript";

const unknown = Symbol("unknown");
export const unknownValue = [unknown] as const;

export type Values = readonly Value[];
export type Invoke = (args: readonly Values[]) => Values;
export type Value =
  | typeof unknown
  | string
  | boolean
  | number
  | null
  | undefined
  | ObjectValue
  | { awaited: Values }
  | Invoke;

type Evaluate = (expression: ts.Expression) => Values;

interface ObjectValue {
  properties: ReadonlyMap<string, Values>;
  complete: boolean;
}

export function object(properties: Iterable<readonly [string, Values]>, complete = false): Value {
  return { properties: new Map(properties), complete };
}

function isObject(value: Value): value is ObjectValue {
  return value !== null && typeof value === "object" && "properties" in value;
}

export function combine(values: Values[]): Values {
  return [...new Set(values.flat())];
}

export function property(values: Values, keys: Values): Values {
  return combine(
    values.flatMap((value) =>
      keys.map((key) =>
        isObject(value) && typeof key === "string"
          ? (value.properties.get(key) ?? (value.complete ? [undefined] : unknownValue))
          : unknownValue,
      ),
    ),
  );
}

function truth(value: Value): boolean | undefined {
  return value === unknown ? undefined : Boolean(value);
}

export function branches(values: Values): { yes: boolean; no: boolean } {
  return {
    yes: values.some((value) => truth(value) !== false),
    no: values.some((value) => truth(value) !== true),
  };
}

function equality(left: Values, right: Values, equal = true): Values {
  return left.flatMap((a) =>
    right.map((b): Value => (a === unknown || b === unknown ? unknown : (a === b) === equal)),
  );
}

function binaryValues(operator: ts.SyntaxKind, left: Values, right: () => Values): Values {
  switch (operator) {
    case ts.SyntaxKind.EqualsEqualsEqualsToken:
      return equality(left, right());
    case ts.SyntaxKind.ExclamationEqualsEqualsToken:
      return equality(left, right(), false);
    case ts.SyntaxKind.AmpersandAmpersandToken:
      return shortCircuit(left, right, truth);
    case ts.SyntaxKind.BarBarToken:
      return shortCircuit(left, right, (value) => (value === unknown ? undefined : !value));
    case ts.SyntaxKind.QuestionQuestionToken:
      return shortCircuit(left, right, (value) => (value === unknown ? undefined : value == null));
    default:
      right();
      return unknownValue;
  }
}

function shortCircuit(
  left: Values,
  right: () => Values,
  useRight: (value: Value) => boolean | undefined,
): Values {
  const retained = left.filter((value) => useRight(value) !== true);
  return left.some((value) => useRight(value) !== false) ? combine([retained, right()]) : retained;
}

function objectValues(node: ts.ObjectLiteralExpression, evaluate: Evaluate): Values {
  const properties = new Map<string, Values>();
  let complete = true;
  for (const member of node.properties) {
    const part = objectMember(member, evaluate);
    if (!part.complete) properties.clear();
    complete &&= part.complete;
    for (const [key, value] of part.properties) properties.set(key, value);
  }
  return [{ properties, complete }];
}

function objectMember(member: ts.ObjectLiteralElementLike, evaluate: Evaluate): ObjectValue {
  if (ts.isSpreadAssignment(member)) {
    const spreads = evaluate(member.expression);
    if (spreads.length === 1 && isObject(spreads[0])) return spreads[0];
    return { properties: new Map(), complete: false };
  }
  const { name } = member;
  if (name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name))) {
    const values = propertyInitializer(member, evaluate);
    return { properties: new Map([[name.text, values]]), complete: true };
  }
  propertyInitializer(member, evaluate);
  return { properties: new Map(), complete: false };
}

function propertyInitializer(member: ts.ObjectLiteralElementLike, evaluate: Evaluate): Values {
  if (ts.isPropertyAssignment(member)) return evaluate(member.initializer);
  if (ts.isShorthandPropertyAssignment(member)) return evaluate(member.name);
  return unknownValue;
}

function literal(node: ts.Expression): Values | undefined {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isNumericLiteral(node)) return [Number(node.text)];
  if (node.kind === ts.SyntaxKind.TrueKeyword) return [true];
  if (node.kind === ts.SyntaxKind.FalseKeyword) return [false];
  if (node.kind === ts.SyntaxKind.NullKeyword) return [null];
  return undefined;
}

export function evaluateExpression(node: ts.Expression, evaluate: Evaluate): Values | undefined {
  const value = literal(node);
  if (value) return value;
  if (ts.isPropertyAccessExpression(node))
    return property(evaluate(node.expression), [node.name.text]);
  if (ts.isElementAccessExpression(node))
    return property(evaluate(node.expression), evaluate(node.argumentExpression));
  if (ts.isObjectLiteralExpression(node)) return objectValues(node, evaluate);
  if (ts.isAwaitExpression(node)) {
    return combine(
      evaluate(node.expression).map((value) =>
        value && typeof value === "object" && "awaited" in value ? value.awaited : [value],
      ),
    );
  }
  return evaluateOperator(node, evaluate);
}

function evaluateOperator(node: ts.Expression, evaluate: Evaluate): Values | undefined {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    return evaluate(node.expression);
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return evaluate(node.operand).map((value) => (value === unknown ? unknown : !value));
  }
  if (ts.isBinaryExpression(node)) {
    return binaryValues(node.operatorToken.kind, evaluate(node.left), () => evaluate(node.right));
  }
  if (ts.isConditionalExpression(node)) {
    const { yes, no } = branches(evaluate(node.condition));
    return combine([yes ? evaluate(node.whenTrue) : [], no ? evaluate(node.whenFalse) : []]);
  }
  return undefined;
}

export function objectMethodResult(
  expression: ts.Expression,
  args: readonly Values[],
  evaluate: Evaluate,
): Values | undefined {
  if (!ts.isPropertyAccessExpression(expression)) return;
  const receiver = expression.expression;
  const [first = unknownValue, second = unknownValue] = args;
  if (expression.name.text === "startsWith") {
    return evaluate(receiver).flatMap((value) =>
      first.map(
        (prefix): Value =>
          typeof value === "string" && typeof prefix === "string"
            ? value.startsWith(prefix)
            : unknown,
      ),
    );
  }
  if (
    expression.name.text === "hasOwn" &&
    ts.isIdentifier(receiver) &&
    receiver.text === "Object"
  ) {
    return first.flatMap((value) =>
      second.map(
        (key): Value =>
          isObject(value) && typeof key === "string" ? hasProperty(value, key) : unknown,
      ),
    );
  }
  return undefined;
}

function hasProperty(value: ObjectValue, key: string): Value {
  if (value.properties.has(key)) return true;
  return value.complete ? false : unknown;
}

export function switchEntries(
  clauses: ts.NodeArray<ts.CaseOrDefaultClause>,
  selected: Values,
  evaluate: Evaluate,
) {
  const starts = new Set<number>();
  let remaining = selected;
  for (const [index, clause] of clauses.entries()) {
    if (!ts.isCaseClause(clause)) continue;
    const selectors = evaluate(clause.expression);
    remaining = remaining.filter((value) => {
      const { yes, no } = branches(equality([value], selectors));
      if (yes) starts.add(index);
      return no;
    });
    if (!remaining.length) break;
  }
  const defaultIndex = clauses.findIndex(ts.isDefaultClause);
  if (remaining.length && defaultIndex !== -1) starts.add(defaultIndex);
  return { starts: [...starts], canSkip: remaining.length > 0 && defaultIndex === -1 };
}
