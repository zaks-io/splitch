import ts from "typescript";
import { type CallContext, type d1Values, invoke } from "./d1-values";
import { bodyOf, returns, strings } from "./expressions";
import { calleeName, type SourceProgram } from "./program";
import { sqlAccesses } from "./sql";

export function d1Expressions(program: SourceProgram, values: ReturnType<typeof d1Values>) {
  const { checker } = program;

  function tableName(expression: ts.Expression): string[] {
    const type = checker.getTypeAtLocation(expression);
    const details = type.getProperty("_");
    const name =
      details && checker.getTypeOfSymbolAtLocation(details, expression).getProperty("name");
    const table = name && checker.getTypeOfSymbolAtLocation(name, expression);
    return table?.isStringLiteral() ? [table.value] : [];
  }

  function render(
    input: ts.Expression,
    context: CallContext,
    seen = new Set<ts.Expression>(),
  ): string[] {
    return values
      .selected({ expression: input, context })
      .flatMap(({ expression, context: scope }) => {
        if (seen.has(expression)) return [];
        const active = new Set(seen).add(expression);
        return renderExpression(expression, scope, active);
      });
  }

  function renderExpression(
    expression: ts.Expression,
    context: CallContext,
    active: Set<ts.Expression>,
  ): string[] {
    if (ts.isStringLiteralLike(expression)) return [expression.text];
    if (ts.isTaggedTemplateExpression(expression))
      return render(expression.template, context, active);
    if (ts.isTemplateExpression(expression)) return template(expression, context, active);
    if (ts.isCallExpression(expression)) return renderCall(expression, context, active);
    return (
      concatenate(expression, context, active) ?? [
        ...tableName(expression),
        ...strings(expression, checker),
      ]
    );
  }

  function concatenate(
    expression: ts.Expression,
    context: CallContext,
    active: Set<ts.Expression>,
  ): string[] | undefined {
    if (
      !ts.isBinaryExpression(expression) ||
      expression.operatorToken.kind !== ts.SyntaxKind.PlusToken
    )
      return;
    const right = render(expression.right, context, active);
    return render(expression.left, context, active).flatMap((left) =>
      right.map((right) => left + right),
    );
  }

  function template(
    expression: ts.TemplateExpression,
    context: CallContext,
    active: Set<ts.Expression>,
  ): string[] {
    let variants = [expression.head.text];
    for (const { expression: value, literal } of expression.templateSpans) {
      const values = render(value, context, active);
      const parts = values.length ? values : ["?"];
      variants = variants.flatMap((prefix) => parts.map((part) => prefix + part + literal.text));
    }
    return variants;
  }

  function renderCall(
    expression: ts.CallExpression,
    context: CallContext,
    active: Set<ts.Expression>,
  ): string[] {
    const [first] = expression.arguments;
    const method = calleeName(expression.expression);
    if (first && (method === "raw" || method === "sqliteTable"))
      return render(first, context, active);
    const fn = checker.getResolvedSignature(expression)?.declaration;
    if (!fn || !ts.isFunctionLike(fn) || !bodyOf(fn)) return strings(expression, checker);
    if (fn.parameters.some((parameter) => context.has(parameter)))
      return strings(expression, checker);
    const scope = invoke(
      fn,
      expression.arguments.map((expression) => ({ expression, context })),
      context,
    );
    return returns(fn).flatMap((value) => render(value, scope, active));
  }

  return {
    table(expression: ts.Expression, context: CallContext) {
      const names = tableName(expression);
      return names.length ? names : render(expression, context);
    },
    sql(expression: ts.Expression, context: CallContext) {
      const variants = render(expression, context);
      if (variants.length === 0) throw new Error("cannot determine D1 SQL statement");
      return variants.flatMap(sqlAccesses);
    },
  };
}
