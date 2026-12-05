import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";

const testSupport =
  /\.(?:test|spec)\.|\.test-fixture\.|(?:^|-)test-(?:constants|bindings-pool(?:-setup)?|clock|eval-parity-cases|evaluation|execution-context|fixtures?|harness|helpers|kit|kv|markup|seeds|support|types|verifier)\./;

export function sources(directory: string): Map<string, string> {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true }).filter(
    (file) =>
      file.isFile() && /(?<!\.d)\.[cm]?[jt]sx?$/.test(file.name) && !testSupport.test(file.name),
  );
  return new Map(
    files.map((file) => {
      const path = join(file.parentPath, file.name);
      return [path, readFileSync(path, "utf8")];
    }),
  );
}

export function visit(node: ts.Node, inspect: (node: ts.Node) => void): void {
  inspect(node);
  ts.forEachChild(node, (child) => visit(child, inspect));
}

function calleeMember(expression: ts.Expression): ts.Expression {
  if (ts.isPropertyAccessExpression(expression)) return expression.name;
  if (ts.isElementAccessExpression(expression)) return expression.argumentExpression;
  return expression;
}

export function calleeName(expression: ts.Expression): string | undefined {
  const member = calleeMember(expression);
  return ts.isIdentifier(member) || ts.isStringLiteralLike(member) ? member.text : undefined;
}

function callableName(fn: ts.SignatureDeclaration): ts.DeclarationName | undefined {
  if (fn.name) return fn.name;
  if (ts.isVariableDeclaration(fn.parent) || ts.isPropertyAssignment(fn.parent)) {
    return fn.parent.name;
  }
  return undefined;
}

function addToIndex<K, V>(index: Map<K, V[]>, key: K, value: V): void {
  const values = index.get(key);
  if (values) values.push(value);
  else index.set(key, [value]);
}

function workerProgram(sources: ReadonlyMap<string, string>) {
  const inputs = new Map([...sources].map(([path, text]) => [resolve(path), text]));
  const directories = new Set<string>();
  const options: ts.CompilerOptions = {
    allowJs: true,
    jsx: ts.JsxEmit.Preserve,
    lib: ["lib.es2022.d.ts"],
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
    strict: true,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, directoryExists } = host;
  for (const path of inputs.keys()) {
    for (let dir = resolve(path, ".."); !directories.has(dir); dir = resolve(dir, "..")) {
      directories.add(dir);
    }
  }
  // Relative imports resolve inside this Worker. Skip external dependencies, which
  // neither own its Tinybird access nor supply call sites.
  const libDirectory = dirname(ts.getDefaultLibFilePath(options));
  host.fileExists = (path) =>
    inputs.has(path) || (dirname(path) === libDirectory && fileExists(path));
  host.readFile = (path) => inputs.get(path) ?? readFile(path);
  host.directoryExists = (path) => directories.has(path) || directoryExists?.(path) === true;

  const program = ts.createProgram([...inputs.keys()], options, host);
  const checker = program.getTypeChecker();
  const files = [...inputs.keys()].map((path) => {
    const file = program.getSourceFile(path);
    if (!file || program.getSyntacticDiagnostics(file).length > 0) {
      throw new Error(`${path}: cannot parse Worker source for Tinybird access`);
    }
    return file;
  });

  return { files, checker };
}

function contextualMethod(fn: ts.SignatureDeclaration, name: string, checker: ts.TypeChecker) {
  // A transport's object literal methods are called through their declared interface.
  const object = ts.isPropertyAssignment(fn.parent) ? fn.parent.parent : fn.parent;
  if (!ts.isObjectLiteralExpression(object)) return undefined;
  return checker.getContextualType(object)?.getProperty(name);
}

export function sourceProgram(sources: ReadonlyMap<string, string>) {
  const { files, checker } = workerProgram(sources);

  function symbolOf(node: ts.Node): ts.Symbol | undefined {
    const symbol = checker.getSymbolAtLocation(node);
    return symbol && symbol.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(symbol)
      : symbol;
  }

  const calls = new Map<string, ts.CallExpression[]>();
  const aliases = new Map<ts.Symbol, string[]>();
  function indexCall(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name) addToIndex(calls, name, node);
    }
  }
  function indexImport(node: ts.Node): void {
    if (!ts.isImportClause(node) && !ts.isImportSpecifier(node)) return;
    if (!node.name) return;
    const symbol = symbolOf(node.name);
    if (symbol) addToIndex(aliases, symbol, node.name.text);
  }

  for (const file of files) {
    visit(file, (node) => {
      indexCall(node);
      indexImport(node);
    });
  }

  const byFunction = new Map<ts.SignatureDeclaration, ts.CallExpression[]>();
  function callers(fn: ts.SignatureDeclaration): ts.CallExpression[] {
    const cached = byFunction.get(fn);
    if (cached) return cached;
    const name = callableName(fn);
    if (!name || (!ts.isIdentifier(name) && !ts.isStringLiteralLike(name))) return [];

    const declared = symbolOf(name);
    const contract = contextualMethod(fn, name.text, checker);
    const names = new Set([name.text, ...(declared ? (aliases.get(declared) ?? []) : [])]);
    const found = [...names].flatMap((name) =>
      (calls.get(name) ?? []).filter(({ expression }) => {
        const symbol = symbolOf(calleeMember(expression));
        return symbol !== undefined && (symbol === declared || symbol === contract);
      }),
    );
    byFunction.set(fn, found);
    return found;
  }

  return { files, checker, callers };
}
