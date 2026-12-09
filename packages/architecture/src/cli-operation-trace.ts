import ts from "typescript";
import { sourceError } from "./access/ownership";
import { calleeName, initializer } from "./access/program";
import {
  branches,
  combine,
  evaluateExpression,
  type Invoke,
  objectMethodResult,
  property,
  switchEntries,
  unknownValue,
  type Value,
  type Values,
} from "./cli-operation-values";
import { literalValues } from "./tinybird-access-targets";

type Bindings = Map<ts.Symbol, Values>;
type LocalFunction = ts.SignatureDeclaration & { body: ts.ConciseBody };

export interface TraceProgram {
  checker: ts.TypeChecker;
  files: ReadonlySet<ts.SourceFile>;
  /** Symbols some assignment writes to; their values are unknown wherever they are read. */
  mutated: ReadonlySet<ts.Symbol>;
  /** Every `callOperationById` site a trace evaluated, so unreached sites can fail the check. */
  reached: Set<ts.CallExpression>;
}

export function traceCliOperations(
  entry: ts.FunctionDeclaration,
  argument: Value,
  program: TraceProgram,
  command: string,
): string[] {
  return new OperationTrace(program, command).run(entry, argument);
}

function isAsync(fn: LocalFunction): boolean {
  return (
    ts.canHaveModifiers(fn) &&
    ts.getModifiers(fn)?.some(({ kind }) => kind === ts.SyntaxKind.AsyncKeyword) === true
  );
}

/** A braced case body, so its `break` still ends the case. */
function flat(statement: ts.Statement): ts.Statement[] {
  return ts.isBlock(statement) ? statement.statements.flatMap(flat) : [statement];
}

// Evaluate dispatch selectors and operation arguments. Where runtime data is unknown, follow
// every possible branch and require a finite set of operation IDs at each reachable SDK call.
class OperationTrace {
  private operations = new Set<string>();
  private active = new Set<LocalFunction>();
  private recursed = new Set<LocalFunction>();
  private sites = 0;
  private checker: ts.TypeChecker;

  constructor(
    private program: TraceProgram,
    private command: string,
  ) {
    this.checker = program.checker;
  }

  run(entry: ts.FunctionDeclaration, argument: Value): string[] {
    if (!this.isLocalFunction(entry)) throw sourceError(entry, "missing CLI dispatcher body");
    this.invoke(entry, new Map(), [[argument]]);
    return [...this.operations];
  }

  private isLocalFunction(node: ts.Node | undefined): node is LocalFunction {
    return (
      !!node &&
      ts.isFunctionLike(node) &&
      "body" in node &&
      !!node.body &&
      this.program.files.has(node.getSourceFile())
    );
  }

  private bind(name: ts.BindingName, values: Values, bindings: Bindings): void {
    if (ts.isIdentifier(name)) {
      const symbol = this.checker.getSymbolAtLocation(name);
      if (symbol) bindings.set(symbol, values);
    }
    if (!ts.isObjectBindingPattern(name)) return;
    for (const element of name.elements) {
      const key = element.propertyName ?? element.name;
      if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) {
        this.bind(element.name, property(values, [key.text]), bindings);
      }
    }
  }

  private invoke(fn: LocalFunction, closure: Bindings, args: readonly Values[]): Values {
    if (this.active.has(fn)) return this.reenter(fn, args);
    const sitesBefore = this.sites;
    const bindings = new Map(closure);
    for (const [index, parameter] of fn.parameters.entries()) {
      this.bind(
        parameter.name,
        args[index] ?? this.evaluate(parameter.initializer, bindings),
        bindings,
      );
    }
    this.active.add(fn);
    let values: Values;
    try {
      values = this.returns(fn.body, bindings);
    } finally {
      this.active.delete(fn);
    }
    if (this.recursed.delete(fn) && this.sites > sitesBefore) {
      throw sourceError(
        fn,
        `splitch ${this.command}: a recursive function that calls an operation cannot be traced`,
      );
    }
    return isAsync(fn) ? [{ awaited: values }] : values;
  }

  /**
   * Re-entry skips the body but still runs its callbacks, such as an authorization retry nested
   * in another's callback. New strings could be operation IDs, so `invoke` fails on them.
   */
  private reenter(fn: LocalFunction, args: readonly Values[]): Values {
    for (const value of args.flat()) if (typeof value === "function") value([]);
    if (args.some((values) => values.some((value) => typeof value === "string"))) {
      this.recursed.add(fn);
    }
    return unknownValue;
  }

  private returns(body: ts.ConciseBody, bindings: Bindings): Values {
    if (!ts.isBlock(body)) return this.evaluate(body, bindings);
    const returns: Values[] = [];
    if (this.walk(body, bindings, returns)) returns.push([undefined]);
    return combine(returns);
  }

  private recordOperation(node: ts.CallExpression, values: Values): Values {
    this.program.reached.add(node);
    this.sites += 1;
    const arg = node.arguments[0];
    const ids = values.every((value) => typeof value === "string")
      ? values
      : arg
        ? literalValues(arg, this.checker)
        : [];
    if (ids.length === 0) {
      throw sourceError(
        arg ?? node,
        `splitch ${this.command}: cannot resolve the operation ID passed to callOperationById`,
      );
    }
    for (const id of ids) this.operations.add(id);
    return unknownValue;
  }

  private call(node: ts.CallExpression, bindings: Bindings): Values {
    const callee = this.evaluate(node.expression, bindings);
    const args = node.arguments.map((arg) => this.evaluate(arg, bindings));
    if (calleeName(node.expression) === "callOperationById") {
      return this.recordOperation(node, args[0] ?? unknownValue);
    }
    const functions = callee.filter((value): value is Invoke => typeof value === "function");
    if (functions.length) return combine(functions.map((fn) => fn(args)));
    const declaration = this.checker.getResolvedSignature(node)?.declaration;
    if (this.isLocalFunction(declaration)) return this.invoke(declaration, bindings, args);
    const result = objectMethodResult(node.expression, args, (expr) =>
      this.evaluate(expr, bindings),
    );
    if (result) return result;

    // An external function may invoke a callback whose body is in the CLI.
    for (const value of args.flat()) {
      if (typeof value === "function") value([]);
    }
    return unknownValue;
  }

  private identifier(node: ts.Identifier, bindings: Bindings): Values {
    if (node.text === "undefined") return [undefined];
    const symbol = ts.isShorthandPropertyAssignment(node.parent)
      ? this.checker.getShorthandAssignmentValueSymbol(node.parent)
      : this.checker.getSymbolAtLocation(node);
    const resolved =
      symbol && symbol.flags & ts.SymbolFlags.Alias
        ? this.checker.getAliasedSymbol(symbol)
        : symbol;
    if (resolved && this.program.mutated.has(resolved)) return unknownValue;
    const bound = symbol && bindings.get(symbol);
    if (bound) return bound;
    const declaration = resolved?.valueDeclaration;
    if (this.isLocalFunction(declaration)) {
      return [(args) => this.invoke(declaration, bindings, args)];
    }
    const initial = initializer(node, this.checker);
    return initial === node ? unknownValue : this.evaluate(initial, bindings);
  }

  private evaluate(node: ts.Expression | undefined, bindings: Bindings): Values {
    if (!node) return unknownValue;
    if (ts.isIdentifier(node)) return this.identifier(node, bindings);
    if (ts.isCallExpression(node)) return this.call(node, bindings);
    if (this.isLocalFunction(node)) return [(args) => this.invoke(node, bindings, args)];
    const result = evaluateExpression(node, (expression) => this.evaluate(expression, bindings));
    if (result) return result;
    ts.forEachChild(node, (child) => {
      this.walk(child, bindings, []);
    });
    return unknownValue;
  }

  private walk(node: ts.Node, bindings: Bindings, returns: Values[]): boolean {
    if (ts.isBlock(node)) {
      const scope = new Map(bindings);
      return node.statements.every((statement) => this.walk(statement, scope, returns));
    }
    if (ts.isVariableDeclaration(node)) {
      const values = this.evaluate(node.initializer, bindings);
      if (node.parent.flags & ts.NodeFlags.Const) this.bind(node.name, values, bindings);
      return true;
    }
    if (ts.isReturnStatement(node)) {
      returns.push(node.expression ? this.evaluate(node.expression, bindings) : [undefined]);
      return false;
    }
    if (ts.isThrowStatement(node)) {
      this.evaluate(node.expression, bindings);
      return false;
    }
    return this.walkBranches(node, bindings, returns);
  }

  private walkBranches(node: ts.Node, bindings: Bindings, returns: Values[]): boolean {
    if (ts.isIfStatement(node)) {
      const { yes, no } = branches(this.evaluate(node.expression, bindings));
      const thenContinues = yes && this.walk(node.thenStatement, new Map(bindings), returns);
      const elseContinues =
        no && (!node.elseStatement || this.walk(node.elseStatement, new Map(bindings), returns));
      return thenContinues || elseContinues;
    }
    if (ts.isSwitchStatement(node)) return this.walkSwitch(node, bindings, returns);
    if (ts.isTryStatement(node)) return this.walkTry(node, bindings, returns);
    if (this.isLocalFunction(node)) return true;
    if (ts.isExpression(node)) this.evaluate(node, bindings);
    else
      ts.forEachChild(node, (child) => {
        this.walk(child, bindings, returns);
      });
    return true;
  }

  private walkSwitch(node: ts.SwitchStatement, bindings: Bindings, returns: Values[]): boolean {
    const clauses = node.caseBlock.clauses;
    const { starts, canSkip } = switchEntries(
      clauses,
      this.evaluate(node.expression, bindings),
      (expression) => this.evaluate(expression, bindings),
    );
    const continuations = starts.map((index) => {
      const scope = new Map(bindings);
      const statements = clauses.slice(index).flatMap(({ statements }) => statements.flatMap(flat));
      for (const statement of statements) {
        if (ts.isBreakStatement(statement)) return true;
        if (!this.walk(statement, scope, returns)) return false;
      }
      return true;
    });
    return canSkip || continuations.some(Boolean);
  }

  private walkTry(node: ts.TryStatement, bindings: Bindings, returns: Values[]): boolean {
    const tried = this.walk(node.tryBlock, bindings, returns);
    const caught = node.catchClause && this.walk(node.catchClause.block, bindings, returns);
    const finalized = !node.finallyBlock || this.walk(node.finallyBlock, bindings, returns);
    return finalized && (tried || caught === true);
  }
}
