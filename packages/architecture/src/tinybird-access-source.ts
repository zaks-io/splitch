import ts from "typescript";

export function pipeNames(file: string): string[] {
  const names = file.matchAll(
    /(?:\bconst \w+\s*=\s*|\.(?:readPipe|runCopyPipe)\(\s*)"([a-z_]\w*)"/g,
  );
  return [...names].flatMap(([, name]) => (name ? [name] : []));
}

/** Read the datasource argument at each direct Tinybird Events API call. */
export function appendNames(path: string, file: string, queueDelivery = false): string[] {
  if (!file.includes('"/v0/events"')) return [];
  const literals = new Map(
    [...file.matchAll(/\bconst (\w+) = "([a-z_]\w*)";/g)].map(([, name, value]) => [name, value]),
  );
  return [...file.matchAll(/\.searchParams\.set\("name",\s*(?:"([a-z_]\w*)"|(\w+))\)/g)].flatMap(
    ([, literal, variable]) => {
      const name = literal ?? literals.get(variable);
      // The Event Ingest delivery helper receives this from the queue caller.
      if (variable === "datasource" && queueDelivery) return [];
      if (!name) throw new Error(`${path}: cannot resolve Tinybird append datasource ${variable}`);
      return [name];
    },
  );
}

export function queueAppendNames(files: ReadonlyMap<string, string>): string[] {
  const raw = files
    .get("raw-event-queue-envelope.ts")
    ?.match(/\btype RawEventDatasource = (.+?);/s);
  if (!raw?.[1]) throw new Error("Cannot read the RawEventDatasource union");
  const names = raw[1].matchAll(/"(\w+)"/g);
  const deliveryCalls = [...files.values()].flatMap((file) => [
    ...file.matchAll(/\btinybirdDelivery\(env,\s*"(\w+)"\)/g),
  ]);
  const datasources = new Set<string>();
  for (const [, name] of [...names, ...deliveryCalls]) {
    if (name) datasources.add(name);
  }
  return [...datasources];
}

const prefix = "/v0/datasources/";
const deletePath = /\/v0\/datasources\/([^/]+)\/delete(?:[?#]|$)/;
const datasourceName = /^[a-z_]\w*$/;

function* nodes(root: ts.Node): Generator<ts.Node> {
  yield root;
  for (const child of root.getChildren()) yield* nodes(child);
}

function unreadable(node: ts.Node): Error {
  const file = node.getSourceFile();
  const { line } = file.getLineAndCharacterOfPosition(node.getStart());
  return new Error(`${file.fileName}:${line + 1}: cannot resolve Tinybird deletion datasource`);
}

function deleteTarget(node: ts.Node): string | ts.Expression | undefined {
  if (ts.isStringLiteralLike(node)) {
    if (node.text.endsWith(prefix)) throw unreadable(node);
    return deletePath.exec(node.text)?.[1];
  }
  if (!ts.isTemplateExpression(node)) return;

  const text =
    node.head.text +
    node.templateSpans.map((span, index) => `{${index}}${span.literal.text}`).join("");
  const name = deletePath.exec(text)?.[1];
  if (!name && text.includes(prefix) && text.includes("/delete")) throw unreadable(node);
  if (!name) return;
  if (datasourceName.test(name)) return name;

  const index = /^\{(\d+)\}$/.exec(name)?.[1];
  const span = index === undefined ? undefined : node.templateSpans[Number(index)];
  if (!span) throw unreadable(node);
  return span.expression;
}

function literalNames(expression: ts.Expression, checker: ts.TypeChecker): string[] {
  const type = checker.getTypeAtLocation(expression);
  return (type.isUnion() ? type.types : [type]).map((member) => {
    if (!member.isStringLiteral() || !datasourceName.test(member.value)) {
      throw unreadable(expression);
    }
    return member.value;
  });
}

function parameterArguments(target: ts.Expression, checker: ts.TypeChecker): ts.Expression[] {
  if (!ts.isIdentifier(target)) return [target];
  const parameter = checker.getSymbolAtLocation(target)?.valueDeclaration;
  if (!parameter || !ts.isParameter(parameter) || !ts.isFunctionDeclaration(parameter.parent)) {
    return [target];
  }
  const { name, parameters } = parameter.parent;
  if (!name) throw unreadable(target);

  const symbol = checker.getSymbolAtLocation(name);
  const index = parameters.indexOf(parameter);
  const argumentsAtCalls = [...nodes(name.getSourceFile())]
    .filter(ts.isIdentifier)
    .filter((node) => node !== name && checker.getSymbolAtLocation(node) === symbol)
    .map((node) => {
      const call = node.parent;
      if (!ts.isCallExpression(call) || call.expression !== node || !call.arguments[index]) {
        throw unreadable(node);
      }
      return call.arguments[index];
    });
  if (argumentsAtCalls.length === 0) throw unreadable(target);
  return argumentsAtCalls;
}

function fileDeletions(file: ts.SourceFile, checker: ts.TypeChecker): string[] {
  const targets = [...nodes(file)].flatMap((node) => {
    const target = deleteTarget(node);
    if (target === undefined) return [];
    if (typeof target === "string") {
      if (!datasourceName.test(target)) throw unreadable(node);
      return [target];
    }
    return parameterArguments(target, checker).flatMap((argument) =>
      literalNames(argument, checker),
    );
  });
  if (targets.length === 0 && file.text.includes("/delete")) throw unreadable(file);
  return targets;
}

/** Infer literal targets from code, including tuple bindings and narrowed arguments at calls. */
export function tinybirdDeletions(files: ReadonlyMap<string, string>): Map<string, string[]> {
  const candidates = new Map([...files].filter(([, source]) => source.includes(prefix)));
  if (candidates.size === 0) return new Map();

  const options: ts.CompilerOptions = {
    allowJs: true,
    jsx: ts.JsxEmit.Preserve,
    lib: ["lib.es2022.d.ts"],
    noResolve: true,
    strict: true,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile;
  host.readFile = (path) => candidates.get(path) ?? readFile(path);
  const program = ts.createProgram([...candidates.keys()], options, host);
  const checker = program.getTypeChecker();
  return new Map(
    [...candidates.keys()].map((path) => {
      const file = program.getSourceFile(path);
      if (!file || program.getSyntacticDiagnostics(file).length > 0) {
        throw new Error(`${path}: cannot parse Tinybird deletion source`);
      }
      return [path, fileDeletions(file, checker)];
    }),
  );
}
