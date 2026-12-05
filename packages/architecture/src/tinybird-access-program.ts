import { dirname, relative, resolve, sep } from "node:path";
import ts from "typescript";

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

function addToIndex<K, V>(index: Map<K, V[]>, key: K, value: V): void {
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
  host.readFile = (path) => inputs.get(path) ?? readFile(path);
  host.directoryExists = (path) => directories.has(path) || directoryExists?.(path) === true;
}

function compile(
  roots: string[],
  withinWorker: (path: string) => boolean,
  inputs?: ReadonlyMap<string, string>,
) {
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
  const { fileExists } = host;
  // Relative imports resolve inside this Worker. Skip external dependencies, which
  // neither own its Tinybird access nor supply call sites.
  const libDirectory = dirname(ts.getDefaultLibFilePath(options));
  host.fileExists = (path) =>
    (withinWorker(path) && (inputs?.has(path) || fileExists(path))) ||
    (dirname(path) === libDirectory && fileExists(path));
  if (inputs) overlaySources(host, inputs);

  const program = ts.createProgram(roots, options, host);
  const files = program
    .getSourceFiles()
    .filter((file) => !file.isDeclarationFile && withinWorker(file.fileName));
  for (const path of roots) {
    if (!program.getSourceFile(path))
      throw new Error(`${path}: missing Worker source for Tinybird access`);
  }
  for (const file of files) {
    if (program.getSyntacticDiagnostics(file).length > 0) {
      throw new Error(`${file.fileName}: cannot parse Worker source for Tinybird access`);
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

export function sourceProgram(sources: ReadonlyMap<string, string>) {
  const inputs = new Map([...sources].map(([path, text]) => [resolve(path), text]));
  return indexProgram(compile([...inputs.keys()], (path) => inputs.has(path), inputs));
}

export function workerSourceProgram(
  main: string,
  directory: string,
  overrides?: ReadonlyMap<string, string>,
) {
  return indexProgram(
    compile(
      [main],
      (path) => {
        const parts = relative(directory, path).split(sep);
        return parts[0] !== ".." && !parts.includes("node_modules");
      },
      overrides,
    ),
  );
}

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

  return { files, checker, uses };
}
