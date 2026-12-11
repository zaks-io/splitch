import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { type ModelElement, type ModelLink, metadataList, within } from "./model";

export interface PackageImportRule {
  prefix: string;
  targets: string[];
}

export const TEST_FILE_PATTERN = /\.(?:test|spec)\.tsx?$/;
const PRODUCTION_SOURCE_PATTERN = /\.(?:ts|tsx|sql|pipe|datasource)$/;

const IGNORED_DIRS = new Set(["node_modules", "dist", ".wrangler", "_generated", "coverage"]);
const TEST_HELPER_PATTERNS = [
  TEST_FILE_PATTERN,
  /(?:^|\/)(?:test|tests)\//,
  /(?:^|\/|-)fixtures?\.[cm]?[jt]sx?$/,
  /(?:^|\/|-)harness(?:-core|-pool)?\.[cm]?[jt]sx?$/,
  /(?:^|\/|-)test-(?:harness|support|store|fixtures?)\.[cm]?[jt]sx?$/,
  /(?:^|\/)test-clock\.[cm]?[jt]sx?$/,
  /(?:^|\/)fake-[^/]+\.[cm]?[jt]sx?$/,
  /(?:^|\/)testing\//,
];
const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".mts", ".js", ".mjs"];

export function toPosix(filePath: string): string {
  return filePath.split("\\").join("/");
}

export function repoRelative(rootDir: string, absolutePath: string): string {
  return toPosix(relative(rootDir, absolutePath));
}

export function isTestHelperPath(relPath: string): boolean {
  return TEST_HELPER_PATTERNS.some((pattern) => pattern.test(relPath));
}

export function listFilesRecursive(
  dir: string,
  predicate: (filePath: string) => boolean,
): string[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  return entries
    .flatMap((entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        return IGNORED_DIRS.has(entry.name) ? [] : listFilesRecursive(full, predicate);
      }
      return entry.isFile() && predicate(full) ? [full] : [];
    })
    .sort();
}

export function readPackageImports(packageDir: string): PackageImportRule[] {
  const manifestPath = join(packageDir, "package.json");
  if (!existsSync(manifestPath)) return [];
  const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    imports?: Record<string, string | string[]>;
  };
  if (!parsed.imports) return [];
  const rules: PackageImportRule[] = [];
  for (const [pattern, rawTarget] of Object.entries(parsed.imports)) {
    if (!pattern.startsWith("#") || !pattern.endsWith("*")) continue;
    const targets = (Array.isArray(rawTarget) ? rawTarget : [rawTarget]).filter(
      (value): value is string => typeof value === "string",
    );
    rules.push({ prefix: pattern.slice(0, -1), targets });
  }
  return rules;
}

function isTypeOnlyImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  const bindings = clause.namedBindings;
  if (!bindings || !ts.isNamedImports(bindings)) return false;
  return bindings.elements.length > 0 && bindings.elements.every((el) => el.isTypeOnly);
}

function mockCallSpecifier(node: ts.CallExpression): string | null {
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    const [arg] = node.arguments;
    return arg && ts.isStringLiteral(arg) ? arg.text : null;
  }
  if (!ts.isPropertyAccessExpression(node.expression)) return null;
  const method = node.expression.name.text;
  if (method !== "mock" && method !== "importActual") return null;
  const [arg] = node.arguments;
  return arg && ts.isStringLiteral(arg) ? arg.text : null;
}

function nodeModuleSpecifier(node: ts.Node): string | null {
  if (ts.isImportDeclaration(node)) {
    return !isTypeOnlyImport(node) && ts.isStringLiteral(node.moduleSpecifier)
      ? node.moduleSpecifier.text
      : null;
  }
  if (ts.isExportDeclaration(node)) {
    return !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
      ? node.moduleSpecifier.text
      : null;
  }
  return ts.isCallExpression(node) ? mockCallSpecifier(node) : null;
}

export function extractModuleSpecifiers(filePath: string): string[] {
  const source = ts.createSourceFile(
    filePath,
    readFileSync(filePath, "utf8"),
    ts.ScriptTarget.Latest,
  );
  const specifiers = new Set<string>();
  function visit(node: ts.Node) {
    const spec = nodeModuleSpecifier(node);
    if (spec) specifiers.add(spec);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return [...specifiers];
}

function resolveExistingFile(candidate: string): string | null {
  if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  for (const ext of RESOLVE_EXTENSIONS) {
    const withExt = `${candidate}${ext}`;
    if (existsSync(withExt) && statSync(withExt).isFile()) return withExt;
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    const indexFile = join(candidate, `index${ext}`);
    if (existsSync(indexFile) && statSync(indexFile).isFile()) return indexFile;
  }
  return null;
}

function resolveSubpathSpecifier(
  specifier: string,
  packageDir: string,
  rules: readonly PackageImportRule[],
): string | null {
  for (const rule of rules) {
    if (!specifier.startsWith(rule.prefix)) continue;
    const wildcard = specifier.slice(rule.prefix.length);
    for (const target of rule.targets) {
      const mapped = resolve(packageDir, target.replace("*", wildcard));
      const found = resolveExistingFile(mapped);
      if (found) return found;
    }
  }
  return null;
}

export function resolveSpecifier(
  specifier: string,
  fromFile: string,
  packageDir: string,
  rules: readonly PackageImportRule[],
): string | null {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return resolveExistingFile(resolve(dirname(fromFile), specifier));
  }
  if (specifier.startsWith("#")) {
    return resolveSubpathSpecifier(specifier, packageDir, rules);
  }
  return null;
}

export function coLocatedSubject(testFileAbs: string): string | null {
  const stripped = testFileAbs.replace(/\.(?:test|spec)(\.tsx?)$/, "$1");
  if (stripped === testFileAbs) return null;
  const direct = resolveExistingFile(stripped);
  if (direct) return direct;
  const altExt = stripped.endsWith(".tsx")
    ? stripped.replace(/\.tsx$/, ".ts")
    : stripped.replace(/\.ts$/, ".tsx");
  return resolveExistingFile(altExt);
}

interface AreaRouteRule {
  fqn: string;
  exact: readonly string[];
  prefixes: readonly string[];
}

function matchAreaRoute(routeId: string, rules: readonly AreaRouteRule[]): string | null {
  const exact = rules.filter((rule) => rule.exact.includes(routeId));
  if (exact.length === 1 && exact[0]) return exact[0].fqn;
  const prefixed = rules.flatMap((rule) =>
    rule.prefixes
      .filter((prefix) => routeId === prefix || routeId.startsWith(`${prefix}.`))
      .map((prefix) => ({ fqn: rule.fqn, length: prefix.length })),
  );
  if (prefixed.length === 0) return null;
  const longest = Math.max(...prefixed.map(({ length }) => length));
  const winners = [
    ...new Set(prefixed.filter(({ length }) => length === longest).map((r) => r.fqn)),
  ];
  return winners.length === 1 ? (winners[0] ?? null) : null;
}

export function buildRouteFileOwners(
  elements: readonly ModelElement[],
  rootDir: string,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const appName of ["control-panel", "marketing"] as const) {
    const scope = `splitch.${appName}`;
    const rules: AreaRouteRule[] = elements
      .filter(({ fqn, kind }) => kind === "component" && within(fqn, scope))
      .map(({ fqn, metadata }) => ({
        fqn,
        exact: metadataList(metadata, "explicitRouteIds"),
        prefixes: metadataList(metadata, "routeIdPrefixes"),
      }))
      .filter(({ exact, prefixes }) => exact.length + prefixes.length > 0);
    const routesDir = join(rootDir, "apps", appName, "src", "routes");
    for (const file of listFilesRecursive(routesDir, (p) => /\.tsx?$/.test(p))) {
      const rel = toPosix(relative(routesDir, file));
      if (TEST_FILE_PATTERN.test(rel)) continue;
      const routeId = rel.replace(/\.tsx?$/, "");
      const owner = matchAreaRoute(routeId, rules);
      if (owner) map.set(repoRelative(rootDir, file), owner);
    }
  }
  return map;
}

function isOwnedProductionSource(relPath: string): boolean {
  return PRODUCTION_SOURCE_PATTERN.test(relPath) && !isTestHelperPath(relPath);
}

function resolvedLocalPath(
  resolvedUrl: string,
  rootDir: string,
): { absPath: string; rel: string } | null {
  if (!resolvedUrl.startsWith("file:")) return null;
  const parsed = new URL(resolvedUrl);
  parsed.hash = "";
  const absPath = resolve(fileURLToPath(parsed));
  if (!existsSync(absPath)) return null;
  const rel = repoRelative(rootDir, absPath);
  if (rel.startsWith("..") || rel.startsWith("docs/")) return null;
  return { absPath, rel };
}

function collectLinkFiles(resolvedUrl: string, rootDir: string, target: Set<string>): void {
  const local = resolvedLocalPath(resolvedUrl, rootDir);
  if (!local) return;
  const stats = statSync(local.absPath);
  if (stats.isFile()) {
    if (isOwnedProductionSource(local.rel)) target.add(local.rel);
    return;
  }
  if (!stats.isDirectory()) return;
  const files = listFilesRecursive(local.absPath, (p) => PRODUCTION_SOURCE_PATTERN.test(p));
  for (const file of files) {
    const childRel = repoRelative(rootDir, file);
    if (!isTestHelperPath(childRel)) target.add(childRel);
  }
}

function addPipeSource(
  element: ModelElement,
  rootDir: string,
  ensure: (fqn: string) => Set<string>,
): void {
  if (element.kind !== "pipe" || !element.fqn.startsWith("splitch.tinybird.")) return;
  const pipeName = element.fqn.slice("splitch.tinybird.".length);
  const pipeFile = join(rootDir, "infra/tinybird/pipes", `${pipeName}.pipe`);
  if (existsSync(pipeFile)) ensure(element.fqn).add(repoRelative(rootDir, pipeFile));
}

export function collectOwnedSourceFiles(
  elements: readonly ModelElement[],
  links: readonly ModelLink[],
  rootDir: string,
): Map<string, string[]> {
  const filesByNode = new Map<string, Set<string>>();
  const ensure = (fqn: string) => {
    const existing = filesByNode.get(fqn);
    if (existing) return existing;
    const created = new Set<string>();
    filesByNode.set(fqn, created);
    return created;
  };
  for (const link of links) {
    if (link.resolved && !link.owner.startsWith("view ")) {
      collectLinkFiles(link.resolved, rootDir, ensure(link.owner));
    }
  }
  for (const element of elements) addPipeSource(element, rootDir, ensure);
  return new Map([...filesByNode].map(([fqn, files]) => [fqn, [...files].sort()]));
}
