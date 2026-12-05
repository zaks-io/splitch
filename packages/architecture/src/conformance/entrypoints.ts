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

const RUNTIME_MODULE = "cloudflare:workers";
const BASE_CLASS = "WorkerEntrypoint";

const HIDDEN = new Set([
  ts.SyntaxKind.PrivateKeyword,
  ts.SyntaxKind.ProtectedKeyword,
  ts.SyntaxKind.StaticKeyword,
]);

/**
 * Public RPC methods across the class chain, since RPC reaches methods a base class declares.
 * `fetch` is the HTTP surface, so it is not listed as a method.
 */
function rpcMethods(chain: readonly ts.ClassLikeDeclaration[]): string[] {
  const names = chain.flatMap((node) =>
    node.members
      .filter(ts.isMethodDeclaration)
      .filter((member) => !ts.getModifiers(member)?.some((modifier) => HIDDEN.has(modifier.kind)))
      .flatMap((member) => (ts.isIdentifier(member.name) ? [member.name.text] : [])),
  );
  return [...new Set(names)].filter((name) => name !== "fetch").sort();
}

function isRuntimeBaseImport(declaration: ts.Declaration): boolean {
  if (!ts.isImportSpecifier(declaration)) return false;
  const imported = (declaration.propertyName ?? declaration.name).text;
  const module = declaration.parent.parent.parent.moduleSpecifier;
  return imported === BASE_CLASS && ts.isStringLiteral(module) && module.text === RUNTIME_MODULE;
}

function aliasChain(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol[] {
  const chain: ts.Symbol[] = [];
  for (
    let current: ts.Symbol | undefined = symbol;
    current !== undefined && current.flags & ts.SymbolFlags.Alias && !chain.includes(current);
    current = checker.getImmediateAliasedSymbol(current)
  ) {
    chain.push(current);
  }
  return chain;
}

/**
 * Follows the `extends` clause through renamed imports and intermediate base classes, so
 * `class Reports extends Base` counts when `Base` is `WorkerEntrypoint` under another name.
 * Returns the classes from `node` down to the one extending `WorkerEntrypoint`, or undefined.
 */
function entrypointChain(
  checker: ts.TypeChecker,
  node: ts.ClassLikeDeclaration,
  seen = new Set<ts.ClassLikeDeclaration>(),
): ts.ClassLikeDeclaration[] | undefined {
  if (seen.has(node)) return undefined;
  seen.add(node);
  const base = node.heritageClauses?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)
    ?.types[0]?.expression;
  const symbol = base === undefined ? undefined : checker.getSymbolAtLocation(base);
  if (symbol === undefined) return undefined;
  const aliases = aliasChain(checker, symbol);
  if (aliases.some((alias) => alias.declarations?.some(isRuntimeBaseImport))) return [node];
  const resolved = aliases.length > 0 ? checker.getAliasedSymbol(symbol) : symbol;
  for (const declaration of (resolved.declarations ?? []).filter(ts.isClassLike)) {
    const rest = entrypointChain(checker, declaration, seen);
    if (rest !== undefined) return [node, ...rest];
  }
  return undefined;
}

/** `export type` or `import type` anywhere along the chain removes the runtime export. */
function isTypeOnly(checker: ts.TypeChecker, symbol: ts.Symbol): boolean {
  return aliasChain(checker, symbol).some((alias) =>
    alias.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration),
  );
}

/** Unresolved re-exports anywhere in the export graph could hide an entrypoint class. */
function assertResolvedReexports(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  seen = new Set<ts.SourceFile>(),
): void {
  if (seen.has(source)) return;
  seen.add(source);
  for (const statement of source.statements) {
    if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier === undefined) continue;
    const module = checker.getSymbolAtLocation(statement.moduleSpecifier);
    const target = module?.valueDeclaration;
    if (target === undefined || !ts.isSourceFile(target)) {
      throw new Error(
        `${source.fileName} re-exports ${statement.moduleSpecifier.getText()}, which the ` +
          "architecture conformance check cannot resolve",
      );
    }
    assertResolvedReexports(target, checker, seen);
  }
}

function exportEntrypoint(
  checker: ts.TypeChecker,
  symbol: ts.Symbol,
  mainPath: string,
): CodeEntrypoint[] {
  if (isTypeOnly(checker, symbol)) return [];
  const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const declarations = target.declarations ?? [];
  const chain = declarations
    .filter(ts.isClassLike)
    .map((declaration) => entrypointChain(checker, declaration))
    .find((found) => found !== undefined);
  if (chain !== undefined) return [{ name: symbol.name, methods: rpcMethods(chain) }];
  // Any other default export, such as a wrapped handler object, is the fetch handler.
  if (symbol.name === "default") return [{ name: "default", methods: [] }];
  if (declarations.length === 0) {
    throw new Error(
      `${mainPath} exports ${symbol.name}, which the architecture conformance check cannot resolve`,
    );
  }
  return [];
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
