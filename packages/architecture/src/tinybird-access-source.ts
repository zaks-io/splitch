import ts from "typescript";
import { sourceError } from "./access/ownership";
import { calleeName, initializer, type sourceProgram, visit } from "./access/program";
import { checkSqlInterpolations, sqlFrom } from "./tinybird-access-sql";
import {
  type AccessKind,
  type SourceAccess,
  type Target,
  traceTargets,
} from "./tinybird-access-targets";

const targetName = /^[a-z_]\w*$/;
const endpoint = /\/v0\b|\/pipes\/|\bdatasources\//;
const pipeMethods = new Map<string, AccessKind>([
  ["readPipe", "reads"],
  ["runCopyPipe", "calls"],
]);

type Program = ReturnType<typeof sourceProgram>;

function template(node: ts.StringLiteralLike | ts.TemplateExpression): string {
  if (ts.isStringLiteralLike(node)) return node.text;
  return (
    node.head.text + node.templateSpans.map((span, i) => `{${i}}${span.literal.text}`).join("")
  );
}

function target(token: string, node: ts.Node): Target {
  const span = /^\{(\d+)\}$/.exec(token);
  const expression =
    span && ts.isTemplateExpression(node)
      ? node.templateSpans[Number(span[1])]?.expression
      : undefined;
  if (expression) return expression;
  if (targetName.test(token)) return token;
  throw sourceError(node, `cannot resolve Tinybird target ${token}`);
}

function searchParam(node: ts.Node, key: string, checker: ts.TypeChecker): ts.Expression {
  const url = node.parent;
  const variable = url.parent;
  if (
    !ts.isNewExpression(url) ||
    url.arguments?.[0] !== node ||
    !ts.isVariableDeclaration(variable)
  ) {
    throw sourceError(node, `cannot locate Tinybird ${key} query parameter`);
  }
  const symbol = checker.getSymbolAtLocation(variable.name);
  const values: ts.Expression[] = [];
  visit(node.getSourceFile(), (child) => {
    if (!ts.isCallExpression(child) || !ts.isPropertyAccessExpression(child.expression)) return;
    const receiver = child.expression.expression;
    const [name, value] = child.arguments;
    if (
      child.expression.name.text === "set" &&
      ts.isPropertyAccessExpression(receiver) &&
      receiver.name.text === "searchParams" &&
      checker.getSymbolAtLocation(receiver.expression) === symbol &&
      name &&
      ts.isStringLiteralLike(name) &&
      name.text === key &&
      value
    )
      values.push(value);
  });
  const [value] = values;
  if (!value || values.length !== 1) {
    throw sourceError(node, `expected one Tinybird ${key} query parameter`);
  }
  return value;
}

function sqlTarget(expression: ts.Expression, program: Program): Target {
  const query = initializer(expression, program.checker);
  if (ts.isStringLiteralLike(query) || ts.isTemplateExpression(query)) {
    const from = sqlFrom(template(query));
    if (from) {
      if (ts.isTemplateExpression(query)) checkSqlInterpolations(query, program);
      return target(from, query);
    }
  }
  throw sourceError(expression, "cannot resolve Tinybird SQL FROM target");
}

interface Operation {
  kind: AccessKind;
  target: Target;
  suffix?: Target;
  description: string;
  direct?: boolean;
}

function resourceOperation(path: string, node: ts.Node): Operation | undefined {
  const deletion = /^\/datasources\/([^/]+)\/(?:delete|truncate)(?:[?#].*)?$/.exec(path);
  if (deletion?.[1]) {
    return {
      kind: "deletes",
      target: target(deletion[1], node),
      description: "deletion datasource",
    };
  }

  const pipe = /^\/pipes\/([a-z_]\w*|\{\d+\})(\.json|\/copy|\{\d+\})(?:[?#].*)?$/.exec(path);
  if (pipe?.[1] && pipe[2]) {
    const suffix = pipe[2].startsWith("{") ? target(pipe[2], node) : pipe[2];
    return {
      kind: "reads",
      target: target(pipe[1], node),
      suffix,
      description: "pipe name and operation",
    };
  }

  return undefined;
}

function apiPath(
  node: ts.StringLiteralLike | ts.TemplateExpression,
  checker: ts.TypeChecker,
): string | undefined {
  const text = template(node);
  const v0 = text.indexOf("/v0/");
  if (v0 >= 0) return text.slice(v0 + "/v0".length);
  const datasource = /\bdatasources\//.exec(text);
  if (datasource) return `/${text.slice(datasource.index)}`;

  // The version path can be a separate constant, for example `${V0}/jobs/…`.
  if (!ts.isTemplateExpression(node) || node.head.text !== "") return undefined;
  const [base] = node.templateSpans;
  if (!base?.literal.text.startsWith("/")) return undefined;
  const prefix = initializer(base.expression, checker);
  if (ts.isStringLiteralLike(prefix) && prefix.text.endsWith("/v0")) {
    return text.slice("{0}".length);
  }
  return undefined;
}

function pathOperation(
  node: ts.StringLiteralLike | ts.TemplateExpression,
  program: Program,
): Operation | undefined {
  const { checker } = program;
  const path = apiPath(node, checker);
  if (path === undefined) return undefined;
  if (path === "/siteverify" || /^\/jobs(?:\/|[?#]|$)/.test(path)) return;
  if (path === "/events") {
    return {
      kind: "writes",
      target: searchParam(node, "name", checker),
      description: "append datasource",
    };
  }
  if (path === "/sql") {
    return {
      kind: "reads",
      target: sqlTarget(searchParam(node, "q", checker), program),
      description: "SQL FROM target",
    };
  }

  const resource = resourceOperation(path, node);
  if (resource) return resource;
  throw sourceError(node, `unclassified Tinybird API path ${path}`);
}

function transportOperation(node: ts.CallExpression): Operation | undefined {
  const kind = pipeMethods.get(calleeName(node.expression) ?? "");
  if (!kind) return;
  const [name] = node.arguments;
  if (!name) throw sourceError(node, "missing Tinybird pipe name argument");
  return { kind, target: name, description: "pipe name", direct: true };
}

function pipeKind(suffix: string, node: ts.Node): AccessKind {
  if (suffix === ".json") return "reads";
  if (suffix === "/copy") return "calls";
  throw sourceError(node, `unclassified Tinybird pipe operation ${suffix}`);
}

/** A path split across `+` can't be read as a whole, so each fragment alone would go unseen. */
function isConcatenated(node: ts.Node): boolean {
  let child = node;
  while (ts.isParenthesizedExpression(child.parent)) child = child.parent;
  return (
    ts.isBinaryExpression(child.parent) &&
    child.parent.operatorToken.kind === ts.SyntaxKind.PlusToken
  );
}

function operation(node: ts.Node, program: Program): Operation | undefined {
  if (ts.isCallExpression(node)) return transportOperation(node);
  if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
    if (isConcatenated(node) && endpoint.test(template(node))) {
      throw sourceError(node, "Tinybird API path built with +; write it as one template literal");
    }
    return pathOperation(node, program);
  }
  return undefined;
}

export function tinybirdAccess(
  program: Program,
  isLinked: (path: string, caller?: string) => boolean,
): SourceAccess[] {
  if (
    !program.files.some(
      ({ text }) => endpoint.test(text) || /\b(?:readPipe|runCopyPipe)\b/.test(text),
    )
  ) {
    return [];
  }
  const accesses = new Map<string, SourceAccess>();
  function record(node: ts.Node, op: Operation): void {
    const targets = traceTargets(
      node,
      [op.target, op.suffix],
      op.description,
      program,
      isLinked,
      op.direct === true,
    );
    for (const { path, names, caller } of targets) {
      const kinds = names.suffixes?.map((suffix) => pipeKind(suffix, node)) ?? [op.kind];
      const invalid = names.targets.find((name) => !targetName.test(name));
      if (invalid !== undefined) {
        throw sourceError(node, `invalid Tinybird ${op.description} ${invalid}`);
      }
      const events = names.targets.flatMap((name) =>
        kinds.map((kind) => ({ path, name, kind, caller })),
      );
      for (const event of events) {
        accesses.set(JSON.stringify(event), event);
      }
    }
  }
  for (const file of program.files) {
    visit(file, (node) => {
      const op = operation(node, program);
      if (op) record(node, op);
    });
  }
  return [...accesses.values()];
}
