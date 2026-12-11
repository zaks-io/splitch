import ts from "typescript";
import { bodyOf, type expressionIndex, member, returns, strings, unwrap } from "./expressions";
import { enclosingFunction, sourceError } from "./ownership";
import { type SourceProgram, visit } from "./program";

type Invocation = ts.CallExpression | ts.NewExpression;
type Arguments = ReadonlyMap<ts.SignatureDeclaration, Invocation>;

interface Origin {
  binding: string;
  site: ts.Node;
  discriminator?: ts.Node | string;
}

interface Trace {
  path: readonly string[];
  context: Arguments;
  site: ts.Node;
  active: Set<ts.Expression>;
}

function parameterOf(declaration: ts.Declaration | undefined) {
  if (declaration && ts.isParameter(declaration) && ts.isFunctionLike(declaration.parent)) {
    return {
      fn: declaration.parent,
      declaration,
      index: declaration.parent.parameters.indexOf(declaration),
    };
  }
  return undefined;
}

function initializerOf(declaration: ts.Declaration): ts.Expression | undefined {
  if (
    ts.isVariableDeclaration(declaration) ||
    ts.isPropertyDeclaration(declaration) ||
    ts.isPropertyAssignment(declaration)
  ) {
    return declaration.initializer;
  }
  return undefined;
}

function propertyFunction(field: ts.Declaration | undefined): ts.SignatureDeclaration | undefined {
  if (!field) return;
  if (ts.isMethodDeclaration(field)) return field;
  const value = initializerOf(field);
  return value && ts.isArrowFunction(value) ? value : undefined;
}

function proxyTarget(node: ts.Node): ts.Expression | undefined {
  if (
    !ts.isNewExpression(node) ||
    !ts.isIdentifier(node.expression) ||
    node.expression.text !== "Proxy"
  ) {
    return undefined;
  }
  return node.arguments?.[0];
}

const logicalOperators = new Set([
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
]);

export class BindingFlow {
  readonly forwarded = new Set<ts.CallExpression>();

  constructor(
    private readonly program: SourceProgram,
    private readonly index: ReturnType<typeof expressionIndex>,
    private readonly source: (
      expression: ts.Expression,
      path: readonly string[],
    ) => string | undefined,
  ) {}

  resolve(site: ts.Node, receiver: ts.Expression, method?: string): Origin[] {
    const trace = { path: [], site, context: new Map(), active: new Set<ts.Expression>() };
    const direct = this.trace(receiver, trace);
    return direct.length || !method ? direct : this.trace(receiver, { ...trace, path: [method] });
  }

  private trace(value: ts.Expression, trace: Trace): Origin[] {
    const expression = unwrap(value);
    if (trace.active.has(expression)) return [];
    trace.active.add(expression);
    try {
      return this.follow(expression, trace);
    } finally {
      trace.active.delete(expression);
    }
  }

  private follow(expression: ts.Expression, trace: Trace): Origin[] {
    const projected = this.project(expression, trace);
    if (projected.length) return projected;
    const structural = this.structural(expression, trace);
    if (structural) return structural;
    if (ts.isCallExpression(expression)) return this.returned(expression, trace);
    const proxy = proxyTarget(expression);
    if (proxy) return this.trace(proxy, trace);
    const symbol = this.program.symbolOf(expression);
    return (symbol?.declarations ?? []).flatMap((declaration) => this.assigned(declaration, trace));
  }

  private structural(expression: ts.Expression, trace: Trace): Origin[] | undefined {
    if (
      ts.isElementAccessExpression(expression) &&
      !ts.isStringLiteralLike(expression.argumentExpression)
    ) {
      return this.computedProperty(expression, trace);
    }
    const property = member(expression);
    if (property) {
      const origins = this.trace(property.receiver, {
        ...trace,
        path: [property.name, ...trace.path],
      });
      if (origins.length) return origins;
    }
    if (ts.isConditionalExpression(expression)) return this.conditional(expression, trace);
    if (ts.isBinaryExpression(expression) && logicalOperators.has(expression.operatorToken.kind)) {
      return [expression.left, expression.right].flatMap((value) => this.trace(value, trace));
    }
    return undefined;
  }

  private computedProperty(expression: ts.ElementAccessExpression, trace: Trace): Origin[] {
    const keys = strings(expression.argumentExpression, this.program.checker);
    return keys.flatMap((key) =>
      this.trace(expression.expression, { ...trace, path: [key, ...trace.path] }).map((origin) => ({
        ...origin,
        discriminator: key,
      })),
    );
  }

  private project(expression: ts.Expression, trace: Trace): Origin[] {
    const binding = this.source(expression, trace.path);
    if (binding !== undefined) return [{ binding, site: trace.site }];
    const [name, ...path] = trace.path;
    if (name === undefined) return [];
    if (!ts.isObjectLiteralExpression(expression)) return [];
    const field = this.program.checker
      .getTypeAtLocation(expression)
      .getProperty(name)?.valueDeclaration;
    const fn = propertyFunction(field);
    if (fn && !path.length) return this.forwardingMethod(fn, name, trace);
    if (field) return this.assigned(field, { ...trace, path });
    return expression.properties.flatMap((item) =>
      ts.isSpreadAssignment(item) ? this.trace(item.expression, trace) : [],
    );
  }

  private forwardingMethod(fn: ts.SignatureDeclaration, method: string, trace: Trace): Origin[] {
    const body = bodyOf(fn);
    if (!body) return [];
    const origins: Origin[] = [];
    visit(body, (node) => {
      if (!ts.isCallExpression(node)) return;
      const call = member(node.expression);
      if (!call || !sameBindingOperation(method, call.name)) return;
      const source = this.trace(call.receiver, { ...trace, path: [] });
      if (source.length) this.forwarded.add(node);
      origins.push(...source);
    });
    return origins;
  }

  private assigned(declaration: ts.Declaration, trace: Trace): Origin[] {
    const writes = this.index.assignments.get(declaration) ?? [];
    const original = this.originalValue(declaration, trace);
    return [...original, ...writes.flatMap((value) => this.trace(value, trace))];
  }

  private originalValue(declaration: ts.Declaration, trace: Trace): Origin[] {
    const parameter = parameterOf(declaration);
    if (parameter) return this.argument(parameter, trace);
    if (ts.isBindingElement(declaration)) return this.destructured(declaration, trace);
    if (ts.isShorthandPropertyAssignment(declaration)) return this.trace(declaration.name, trace);
    const value = initializerOf(declaration);
    return value ? this.trace(value, trace) : [];
  }

  private destructured(declaration: ts.BindingElement, trace: Trace): Origin[] {
    if (!ts.isObjectBindingPattern(declaration.parent)) return [];
    const key = declaration.propertyName ?? declaration.name;
    if (!ts.isIdentifier(key) && !ts.isStringLiteralLike(key)) return [];
    return this.assigned(declaration.parent.parent, { ...trace, path: [key.text, ...trace.path] });
  }

  private returned(call: ts.CallExpression, trace: Trace): Origin[] {
    const fn = this.index.declarations.get(call);
    if (!fn || !bodyOf(fn)) return [];
    const context = new Map(trace.context).set(fn, call);
    return returns(fn).flatMap((value) => this.trace(value, { ...trace, context }));
  }

  private parameterCalls(fn: ts.SignatureDeclaration): Invocation[] {
    if (ts.isConstructorDeclaration(fn) && fn.parent.name) {
      const symbol = this.program.symbolOf(fn.parent.name);
      return this.index.constructors.filter(
        (node) => this.program.symbolOf(node.expression) === symbol,
      );
    }
    return [
      ...new Set([
        ...(this.index.callsByDeclaration.get(fn) ?? []),
        ...this.program.uses(fn).calls,
      ]),
    ];
  }

  private argument(
    { declaration, fn, index }: NonNullable<ReturnType<typeof parameterOf>>,
    trace: Trace,
  ): Origin[] {
    const proxy =
      index === 0 && ts.isObjectLiteralExpression(fn.parent)
        ? proxyTarget(fn.parent.parent)
        : undefined;
    if (proxy) return this.trace(proxy, trace);
    const bound = trace.context.get(fn);
    const calls = bound ? [bound] : this.parameterCalls(fn);
    return calls.flatMap((call) => {
      const argument = call.arguments?.[index] ?? declaration.initializer;
      if (!argument) return [];
      const site = !bound && enclosingFunction(trace.site) === fn ? call : trace.site;
      return this.trace(argument, { ...trace, site });
    });
  }

  private conditional(expression: ts.ConditionalExpression, trace: Trace): Origin[] {
    const test = this.discriminant(expression.condition);
    if (!test) {
      return [expression.whenTrue, expression.whenFalse].flatMap((value) =>
        this.trace(value, trace),
      );
    }
    const { fn, index, expected, choices } = test;
    const value = trace.context.get(fn)?.arguments?.[index];
    const parameter = value && parameterOf(this.program.symbolOf(unwrap(value))?.valueDeclaration);
    const invocations =
      parameter && !trace.context.has(parameter.fn) ? this.parameterCalls(parameter.fn) : [];
    if (parameter && invocations.length) {
      return invocations.flatMap((call) => {
        const context = new Map(trace.context).set(parameter.fn, call);
        const site = enclosingFunction(trace.site) === parameter.fn ? call : trace.site;
        return this.conditional(expression, { ...trace, context, site });
      });
    }
    const passed = parameter && trace.context.get(parameter.fn)?.arguments?.[parameter.index];
    const selected = passed ?? value;
    const options = selected ? strings(selected, this.program.checker) : choices;
    return this.branches(expression, options, expected, trace);
  }

  private discriminant(condition: ts.Expression) {
    if (
      !ts.isBinaryExpression(condition) ||
      condition.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken
    )
      return;
    if (!ts.isStringLiteralLike(condition.right)) return;
    const parameter = parameterOf(this.program.symbolOf(condition.left)?.valueDeclaration);
    const choices = strings(condition.left, this.program.checker);
    const expected = condition.right.text;
    if (parameter && choices.length > 1 && choices.includes(expected)) {
      return { ...parameter, expected, choices };
    }
    return undefined;
  }

  private branches(
    expression: ts.ConditionalExpression,
    options: readonly string[],
    expected: string,
    trace: Trace,
  ): Origin[] {
    const canMatch = !options.length || options.includes(expected);
    const canDiffer = !options.length || options.some((value) => value !== expected);
    const branches = [
      canMatch ? expression.whenTrue : undefined,
      canDiffer ? expression.whenFalse : undefined,
    ];
    return branches.flatMap((value) =>
      value
        ? this.trace(value, trace).map((origin) => ({
            ...origin,
            discriminator: origin.discriminator ?? value,
          }))
        : [],
    );
  }
}

export function singleOrigin(site: ts.Node, candidates: readonly Origin[], kind: string): Origin[] {
  const bySite = new Map<ts.Node, Map<ts.Node | string, Set<string>>>();
  for (const { binding, site, discriminator } of candidates) {
    const cases = bySite.get(site) ?? new Map();
    const alternative = discriminator ?? site;
    const bindings = cases.get(alternative) ?? new Set();
    bindings.add(binding);
    cases.set(alternative, bindings);
    bySite.set(site, cases);
  }
  if (bySite.size === 0) throw sourceError(site, `cannot resolve ${kind} binding (no candidates)`);
  return [...bySite].flatMap(([site, cases]) =>
    [...cases.values()].map((bindings) => {
      const [binding] = bindings;
      if (!binding || bindings.size !== 1) {
        throw sourceError(
          site,
          `cannot resolve ${kind} binding (${[...bindings].sort().join(", ")})`,
        );
      }
      return { binding, site };
    }),
  );
}

function sameBindingOperation(wrapper: string, inner: string): boolean {
  return wrapper === inner || (wrapper === "get" && inner === "getWithMetadata");
}
