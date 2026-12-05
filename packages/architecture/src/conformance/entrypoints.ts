import { readFileSync } from "node:fs";
import ts from "typescript";

/** A door into a Worker: `default` is the fetch handler, the rest are named WorkerEntrypoints. */
export interface CodeEntrypoint {
  name: string;
  methods: string[];
}

const HIDDEN = new Set([
  ts.SyntaxKind.PrivateKeyword,
  ts.SyntaxKind.ProtectedKeyword,
  ts.SyntaxKind.StaticKeyword,
]);

function hasModifier(node: ts.HasModifiers, kind: ts.SyntaxKind): boolean {
  return ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false;
}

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

function isEntrypointClass(statement: ts.Statement): statement is ts.ClassDeclaration & {
  name: ts.Identifier;
} {
  return (
    ts.isClassDeclaration(statement) &&
    statement.name !== undefined &&
    hasModifier(statement, ts.SyntaxKind.ExportKeyword) &&
    extendsWorkerEntrypoint(statement)
  );
}

/** Re-exports could hide an entrypoint class this check cannot read, so they fail loudly. */
function assertNoHiddenEntrypoint(statement: ts.ExportDeclaration, mainPath: string): void {
  const clause = statement.exportClause;
  if (clause === undefined || !ts.isNamedExports(clause)) {
    throw new Error(`${mainPath} has a wildcard export, which could hide an entrypoint class`);
  }
  const hidden = clause.elements.find((element) => element.name.text.endsWith("Entrypoint"));
  if (hidden !== undefined) {
    throw new Error(
      `${mainPath} re-exports ${hidden.name.text}; declare entrypoint classes in the main ` +
        "module so the architecture conformance check can read their methods.",
    );
  }
}

function statementEntrypoint(statement: ts.Statement, mainPath: string): CodeEntrypoint | null {
  if (ts.isExportAssignment(statement) && statement.isExportEquals !== true) {
    return { name: "default", methods: [] };
  }
  if (isEntrypointClass(statement)) {
    return { name: statement.name.text, methods: rpcMethods(statement) };
  }
  if (ts.isExportDeclaration(statement)) assertNoHiddenEntrypoint(statement, mainPath);
  return null;
}

/** The entrypoints a Worker's main module exports, each declared in that module. */
export function codeEntrypoints(mainPath: string): CodeEntrypoint[] {
  const source = ts.createSourceFile(
    mainPath,
    readFileSync(mainPath, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  return source.statements
    .flatMap((statement) => statementEntrypoint(statement, mainPath) ?? [])
    .sort((a, b) => a.name.localeCompare(b.name));
}
