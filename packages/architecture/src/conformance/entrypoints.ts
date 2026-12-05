import ts from "typescript";

/** A door into a Worker: `default` is the fetch handler, the rest are named WorkerEntrypoints. */
export interface CodeEntrypoint {
  name: string;
  methods: string[];
}

/**
 * Exports only need module resolution and symbol binding, so the program skips the standard
 * library and never type-checks.
 */
const PROGRAM_OPTIONS: ts.CompilerOptions = {
  noEmit: true,
  noLib: true,
  types: [],
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
};

const HIDDEN = new Set([
  ts.SyntaxKind.PrivateKeyword,
  ts.SyntaxKind.ProtectedKeyword,
  ts.SyntaxKind.StaticKeyword,
]);

function extendsWorkerEntrypoint(node: ts.ClassDeclaration): boolean {
  return (
    node.heritageClauses?.some(
      (clause) =>
        clause.token === ts.SyntaxKind.ExtendsKeyword &&
        clause.types.some((type) => type.expression.getText() === "WorkerEntrypoint"),
    ) ?? false
  );
}

/** Public RPC methods. `fetch` is the HTTP surface, so it is not listed as a method. */
function rpcMethods(node: ts.ClassDeclaration): string[] {
  return node.members
    .filter(ts.isMethodDeclaration)
    .filter((member) => !ts.getModifiers(member)?.some((modifier) => HIDDEN.has(modifier.kind)))
    .flatMap((member) => (ts.isIdentifier(member.name) ? [member.name.text] : []))
    .filter((name) => name !== "fetch")
    .sort();
}

/** An unresolved re-export could hide an entrypoint class, so it fails loudly. */
function assertResolvedReexports(source: ts.SourceFile, checker: ts.TypeChecker): void {
  for (const statement of source.statements) {
    if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier === undefined) continue;
    if (checker.getSymbolAtLocation(statement.moduleSpecifier) === undefined) {
      throw new Error(
        `${source.fileName} re-exports ${statement.moduleSpecifier.getText()}, which the ` +
          "architecture conformance check cannot resolve",
      );
    }
  }
}

function exportEntrypoint(
  checker: ts.TypeChecker,
  symbol: ts.Symbol,
  mainPath: string,
): CodeEntrypoint[] {
  if (symbol.name === "default") return [{ name: "default", methods: [] }];
  const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const declarations = target.declarations ?? [];
  if (declarations.length === 0) {
    throw new Error(
      `${mainPath} exports ${symbol.name}, which the architecture conformance check cannot resolve`,
    );
  }
  const entrypoint = declarations
    .filter(ts.isClassDeclaration)
    .find((declaration) => extendsWorkerEntrypoint(declaration));
  return entrypoint === undefined ? [] : [{ name: symbol.name, methods: rpcMethods(entrypoint) }];
}

function moduleEntrypoints(program: ts.Program, mainPath: string): CodeEntrypoint[] {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(mainPath);
  if (source === undefined) throw new Error(`could not read Worker main module ${mainPath}`);
  const module = checker.getSymbolAtLocation(source);
  if (module === undefined) throw new Error(`${mainPath} is not an ES module`);
  assertResolvedReexports(source, checker);
  return checker
    .getExportsOfModule(module)
    .flatMap((symbol) => exportEntrypoint(checker, symbol, mainPath))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The entrypoints each Worker main module exports. Exports are followed through imports and
 * re-exports, so a WorkerEntrypoint declared in another file or package is still read.
 */
export function codeEntrypoints<K>(mains: ReadonlyMap<K, string>): Map<K, CodeEntrypoint[]> {
  const program = ts.createProgram([...mains.values()], PROGRAM_OPTIONS);
  return new Map([...mains].map(([key, path]) => [key, moduleEntrypoints(program, path)]));
}
