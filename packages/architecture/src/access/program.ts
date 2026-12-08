import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { repoRoot } from "../workspace";

export function visit(node: ts.Node, inspect: (node: ts.Node) => void): void {
  inspect(node);
  ts.forEachChild(node, (child) => visit(child, inspect));
}

function calleeMember(expression: ts.Expression): ts.Expression {
  if (ts.isParenthesizedExpression(expression) || ts.isNonNullExpression(expression)) {
    return calleeMember(expression.expression);
  }
  if (ts.isPropertyAccessExpression(expression)) return expression.name;
  if (ts.isElementAccessExpression(expression)) return expression.argumentExpression;
  return expression;
}

export function calleeName(expression: ts.Expression): string | undefined {
  const member = calleeMember(expression);
  return ts.isIdentifier(member) || ts.isStringLiteralLike(member) ? member.text : undefined;
}

export function callableName(fn: ts.SignatureDeclaration): ts.DeclarationName | undefined {
  if (ts.isVariableDeclaration(fn.parent) || ts.isPropertyAssignment(fn.parent)) {
    return fn.parent.name;
  }
  return fn.name;
}

export function initializer(expression: ts.Expression, checker: ts.TypeChecker): ts.Expression {
  const symbol = checker.getSymbolAtLocation(expression);
  const resolved =
    symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const declaration = resolved?.valueDeclaration;
  return declaration &&
    ts.isVariableDeclaration(declaration) &&
    declaration.initializer &&
    ts.isVariableDeclarationList(declaration.parent) &&
    declaration.parent.flags & ts.NodeFlags.Const
    ? declaration.initializer
    : expression;
}

export function addToIndex<K, V>(index: Map<K, V[]>, key: K, value: V): void {
  const values = index.get(key);
  if (values) values.push(value);
  else index.set(key, [value]);
}

function overlaySources(host: ts.CompilerHost, inputs: ReadonlyMap<string, string>): void {
  const { readFile, directoryExists } = host;
  const directories = new Set<string>();
  for (const path of inputs.keys()) {
    for (let dir = dirname(path); !directories.has(dir); dir = dirname(dir)) {
      directories.add(dir);
    }
  }
  const { fileExists } = host;
  host.fileExists = (path) => inputs.has(path) || fileExists(path);
  host.readFile = (path) => inputs.get(path) ?? readFile(path);
  host.directoryExists = (path) => directories.has(path) || directoryExists?.(path) === true;
}

function compile(
  roots: string[],
  options: ts.CompilerOptions,
  ownsSource: (path: string) => boolean,
  inputs?: ReadonlyMap<string, string>,
) {
  const host = ts.createCompilerHost(options);
  if (inputs) overlaySources(host, inputs);
  const program = ts.createProgram(roots, options, host);
  const files = program
    .getSourceFiles()
    .filter((file) => !file.isDeclarationFile && ownsSource(file.fileName));
  for (const path of roots) {
    if (!program.getSourceFile(path)) throw new Error(`${path}: missing Worker source`);
  }
  for (const file of files) {
    if (program.getSyntacticDiagnostics(file).length > 0) {
      throw new Error(`${file.fileName}: cannot parse Worker source`);
    }
  }
  return { files, checker: program.getTypeChecker() };
}

function isImportOrExportName(
  node: ts.Node,
): node is ts.ImportClause | ts.ImportSpecifier | ts.ExportSpecifier {
  return ts.isImportClause(node) || ts.isImportSpecifier(node) || ts.isExportSpecifier(node);
}

function isReferenceName(node: ts.Node): node is ts.Identifier | ts.StringLiteralLike {
  return (
    ts.isIdentifier(node) ||
    (ts.isStringLiteralLike(node) && ts.isElementAccessExpression(node.parent))
  );
}

function contextualMethod(fn: ts.SignatureDeclaration, name: string, checker: ts.TypeChecker) {
  // A transport's object literal methods are called through their declared interface.
  const object = ts.isPropertyAssignment(fn.parent) ? fn.parent.parent : fn.parent;
  if (!ts.isObjectLiteralExpression(object)) return undefined;
  return checker.getContextualType(object)?.getProperty(name);
}

const isolatedOptions: ts.CompilerOptions = {
  allowJs: true,
  jsx: ts.JsxEmit.Preserve,
  lib: ["lib.es2022.d.ts"],
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  module: ts.ModuleKind.ESNext,
  strict: true,
  types: [],
};

export function sourceProgram(sources: ReadonlyMap<string, string>) {
  const inputs = new Map([...sources].map(([path, text]) => [resolve(path), text]));
  return indexProgram(
    compile([...inputs.keys()], isolatedOptions, (path) => inputs.has(path), inputs),
  );
}

export function isolatedSourceProgram(
  main: string,
  directory: string,
  inputs?: ReadonlyMap<string, string>,
) {
  return indexProgram(
    compile([main], isolatedOptions, (path) => workerFile(directory, path), inputs),
  );
}

function workerFile(directory: string, path: string): boolean {
  const parts = relative(directory, path).split(sep);
  return parts[0] !== ".." && !parts.includes("node_modules");
}

function isTestSource(path: string): boolean {
  return /(?:\.test\.[cm]?[jt]sx?$|\/tests?\/)/.test(path);
}

export function workerSourceProgram(
  main: string,
  directory: string,
  overrides?: ReadonlyMap<string, string>,
) {
  const path = join(directory, "tsconfig.json");
  const config = ts.readConfigFile(path, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, directory, {}, path);
  const error = config.error ?? parsed.errors[0];
  if (error)
    throw new Error(`${path}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`);
  const roots = [main, ...parsed.fileNames.filter((file) => file.endsWith(".d.ts"))];
  // TanStack Start's Vite plugin injects the application router through a virtual module.
  if (ts.sys.readFile(main)?.includes("@tanstack/react-start/server-entry")) {
    const router = join(directory, "src/router.tsx");
    if (!ts.sys.fileExists(router))
      throw new Error(`${main}: missing TanStack Start router ${router}`);
    roots.push(router);
  }
  return indexProgram(
    compile(
      roots,
      parsed.options,
      (file) =>
        !isTestSource(file) &&
        (workerFile(directory, file) || /^packages\/[^/]+\/src\//.test(relative(repoRoot, file))),
      overrides,
    ),
  );
}

export type SourceProgram = ReturnType<typeof sourceProgram>;

interface Uses {
  calls: ts.CallExpression[];
  references: ts.Node[];
}

function matchesSymbol(
  symbol: ts.Symbol | undefined,
  expected: readonly (ts.Symbol | undefined)[],
  declarations: readonly ts.Declaration[],
): boolean {
  if (!symbol) return false;
  // The checker can wrap a property in a transient symbol with the same declaration.
  return (
    expected.includes(symbol) ||
    symbol.declarations?.some((declaration) => declarations.includes(declaration)) === true
  );
}

function indexProgram({ files, checker }: ReturnType<typeof compile>) {
  function symbolOf(node: ts.Node): ts.Symbol | undefined {
    const symbol = ts.isShorthandPropertyAssignment(node.parent)
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
    return symbol && symbol.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(symbol)
      : symbol;
  }

  const calls = new Map<string, ts.CallExpression[]>();
  const references = new Map<string, ts.Node[]>();
  const aliases = new Map<ts.Symbol, string[]>();
  const calleeNodes = new Set<ts.Node>();

  function indexCall(call: ts.CallExpression): void {
    calleeNodes.add(calleeMember(call.expression));
    const name = calleeName(call.expression);
    if (name) addToIndex(calls, name, call);
  }
  function indexAlias(name: ts.Identifier): void {
    const symbol = symbolOf(name);
    if (symbol) addToIndex(aliases, symbol, name.text);
  }
  function indexNode(node: ts.Node): void {
    if (ts.isCallExpression(node)) indexCall(node);
    if (isImportOrExportName(node) && node.name && ts.isIdentifier(node.name))
      indexAlias(node.name);
    if (isReferenceName(node)) addToIndex(references, node.text, node);
  }
  for (const file of files) visit(file, indexNode);

  const byFunction = new Map<ts.SignatureDeclaration, Uses>();
  function uses(fn: ts.SignatureDeclaration): Uses {
    const cached = byFunction.get(fn);
    if (cached) return cached;
    const name = callableName(fn);
    if (!name || (!ts.isIdentifier(name) && !ts.isStringLiteralLike(name))) {
      return { calls: [], references: [] };
    }

    const declared = symbolOf(name);
    const contract = contextualMethod(fn, name.text, checker);
    const symbols = [declared, contract];
    const declarations = symbols.flatMap((symbol) => symbol?.declarations ?? []);
    const names = new Set([name.text, ...(declared ? (aliases.get(declared) ?? []) : [])]);
    function matches(node: ts.Node): boolean {
      return matchesSymbol(symbolOf(node), symbols, declarations);
    }
    const found = {
      calls: [...names].flatMap((name) =>
        (calls.get(name) ?? []).filter(({ expression }) => matches(calleeMember(expression))),
      ),
      references: [...names].flatMap((text) =>
        (references.get(text) ?? []).filter((node) => {
          const parent = node.parent;
          return (
            node !== name &&
            !calleeNodes.has(node) &&
            !ts.isPartOfTypeNode(node) &&
            !ts.isTypeNode(parent) &&
            !isImportOrExportName(parent) &&
            !ts.isMethodSignature(parent) &&
            matches(node)
          );
        }),
      ),
    };
    byFunction.set(fn, found);
    return found;
  }

  return { files, checker, uses, symbolOf, calls: [...calls.values()].flat() };
}
