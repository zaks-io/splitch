import { existsSync, readdirSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { sourceOwners } from "./access/ownership";
import { type ModelElement, type ModelLink, within } from "./model";
import {
  buildRouteFileOwners,
  coLocatedSubject,
  collectOwnedSourceFiles,
  extractModuleSpecifiers,
  isTestHelperPath,
  listFilesRecursive,
  type PackageImportRule,
  readPackageImports,
  repoRelative,
  resolveSpecifier,
  TEST_FILE_PATTERN,
  toPosix,
} from "./tests-map-imports";
import { repoRoot } from "./workspace";

type TestScope = "unit" | "integration" | "pipe";

export interface NodeTestInventory {
  fqn: string;
  unitTests: string[];
  integrationTests: string[];
  pipeTests: string[];
}

interface TestAttribution {
  file: string;
  scope: TestScope;
  nodes: string[];
  directImports: string[];
}

export interface TestMap {
  byNode: Map<string, NodeTestInventory>;
  byTestFile: Map<string, TestAttribution>;
  ownedSourceFiles: Map<string, string[]>;
}

const MAX_UNIT_COMPONENTS = 3;

function uniqueComponentOwners(
  candidateFiles: readonly string[],
  scope: string,
  rootDir: string,
  owners: ReturnType<typeof sourceOwners>,
  routeOwners: ReadonlyMap<string, string>,
  kinds: ReadonlyMap<string, string>,
): string[] {
  const matched = new Set<string>();
  for (const absPath of candidateFiles) {
    const rel = repoRelative(rootDir, absPath);
    if (isTestHelperPath(rel)) continue;
    const routeOwner = routeOwners.get(rel);
    if (routeOwner && within(routeOwner, scope)) {
      matched.add(routeOwner);
      continue;
    }
    const found = owners(scope, absPath).filter((fqn) => {
      const kind = kinds.get(fqn);
      return fqn !== scope && (kind === "component" || kind === "durableObject");
    });
    if (found.length === 1 && found[0]) matched.add(found[0]);
  }
  return [...matched].sort();
}

function packageElementTargets(elements: readonly ModelElement[]): Map<string, string> {
  const map = new Map<string, string>();
  const elementIds = new Set(elements.map(({ fqn }) => fqn));
  for (const { fqn, kind } of elements) {
    if (kind === "library" && fqn.startsWith("splitch.shared-packages.")) {
      map.set(fqn.slice("splitch.shared-packages.".length), fqn);
    }
  }
  if (elementIds.has("customer.cloudflare")) map.set("cloudflare", "customer.cloudflare");
  if (elementIds.has("customer.convex")) map.set("convex", "customer.convex");
  return map;
}

function attributePackageTest(
  testFileAbs: string,
  pkgName: string,
  pkgFqn: string,
  productionImports: readonly string[],
  rootDir: string,
  elementIds: ReadonlySet<string>,
): string[] {
  const rel = repoRelative(rootDir, testFileAbs);
  if (pkgName === "cloudflare" && elementIds.has("customer.cloudflare.splitch-state")) {
    const touchesState = productionImports.some((file) =>
      /\/(?:state-schema|splitch-state|state-)/.test(toPosix(file)),
    );
    if (touchesState || /state/.test(basename(rel))) {
      return ["customer.cloudflare.splitch-state"];
    }
  }
  if (
    pkgName === "convex" &&
    elementIds.has("customer.convex.convex-component") &&
    rel.includes("/src/component/")
  ) {
    return ["customer.convex.convex-component"];
  }
  return [pkgFqn];
}

function recordInventory(
  byNode: Map<string, NodeTestInventory>,
  fqn: string,
  scope: TestScope,
  file: string,
): void {
  const existing = byNode.get(fqn) ?? {
    fqn,
    unitTests: [],
    integrationTests: [],
    pipeTests: [],
  };
  if (scope === "unit") existing.unitTests.push(file);
  else if (scope === "integration") existing.integrationTests.push(file);
  else existing.pipeTests.push(file);
  byNode.set(fqn, existing);
}

function attributeSingleAppTest(
  testAbs: string,
  appDir: string,
  scope: string,
  rules: readonly PackageImportRule[],
  rootDir: string,
  owners: ReturnType<typeof sourceOwners>,
  routeOwners: ReadonlyMap<string, string>,
  kinds: ReadonlyMap<string, string>,
): TestAttribution {
  const localImports = extractModuleSpecifiers(testAbs)
    .map((spec) => resolveSpecifier(spec, testAbs, appDir, rules))
    .filter((resolved): resolved is string => resolved !== null);
  const subject = coLocatedSubject(testAbs);
  const candidates = subject ? [subject, ...localImports] : localImports;
  const matched = uniqueComponentOwners(candidates, scope, rootDir, owners, routeOwners, kinds);
  const isUnit = matched.length >= 1 && matched.length <= MAX_UNIT_COMPONENTS;
  return {
    file: repoRelative(rootDir, testAbs),
    scope: isUnit ? "unit" : "integration",
    nodes: isUnit ? matched : [scope],
    directImports: [...new Set(localImports.map((p) => repoRelative(rootDir, p)))].sort(),
  };
}

function scanAppTests(
  appName: string,
  rootDir: string,
  owners: ReturnType<typeof sourceOwners>,
  routeOwners: ReadonlyMap<string, string>,
  kinds: ReadonlyMap<string, string>,
  byNode: Map<string, NodeTestInventory>,
  byTestFile: Map<string, TestAttribution>,
): void {
  const scope = `splitch.${appName}`;
  if (!kinds.has(scope)) return;
  const appDir = join(rootDir, "apps", appName);
  const rules = readPackageImports(appDir);
  const testFiles = [
    ...listFilesRecursive(join(appDir, "src"), (p) => TEST_FILE_PATTERN.test(p)),
    ...listFilesRecursive(join(appDir, "test"), (p) => TEST_FILE_PATTERN.test(p)),
  ];
  for (const testAbs of testFiles) {
    const attribution = attributeSingleAppTest(
      testAbs,
      appDir,
      scope,
      rules,
      rootDir,
      owners,
      routeOwners,
      kinds,
    );
    byTestFile.set(attribution.file, attribution);
    for (const node of attribution.nodes) {
      recordInventory(byNode, node, attribution.scope, attribution.file);
    }
  }
}

function scanPackageTests(
  pkgName: string,
  pkgFqn: string,
  rootDir: string,
  elementIds: ReadonlySet<string>,
  byNode: Map<string, NodeTestInventory>,
  byTestFile: Map<string, TestAttribution>,
): void {
  const pkgDir = join(rootDir, "packages", pkgName);
  const rules = readPackageImports(pkgDir);
  const testFiles = [
    ...listFilesRecursive(join(pkgDir, "src"), (p) => TEST_FILE_PATTERN.test(p)),
    ...listFilesRecursive(join(pkgDir, "test"), (p) => TEST_FILE_PATTERN.test(p)),
  ];
  for (const testAbs of testFiles) {
    const rel = repoRelative(rootDir, testAbs);
    const localImports = extractModuleSpecifiers(testAbs)
      .map((spec) => resolveSpecifier(spec, testAbs, pkgDir, rules))
      .filter((resolved): resolved is string => resolved !== null);
    const prodImports = localImports.filter((p) => !isTestHelperPath(repoRelative(rootDir, p)));
    const nodes = attributePackageTest(testAbs, pkgName, pkgFqn, prodImports, rootDir, elementIds);
    const directImports = [...new Set(localImports.map((p) => repoRelative(rootDir, p)))].sort();
    byTestFile.set(rel, { file: rel, scope: "unit", nodes, directImports });
    for (const node of nodes) recordInventory(byNode, node, "unit", rel);
  }
}

function scanTinybirdTests(
  rootDir: string,
  elementIds: ReadonlySet<string>,
  byNode: Map<string, NodeTestInventory>,
  byTestFile: Map<string, TestAttribution>,
): void {
  const testsDir = join(rootDir, "infra/tinybird/tests");
  for (const yamlAbs of listFilesRecursive(testsDir, (p) => extname(p) === ".yaml")) {
    const pipeName = basename(yamlAbs, ".yaml");
    const fqn = `splitch.tinybird.${pipeName}`;
    if (!elementIds.has(fqn)) continue;
    const rel = repoRelative(rootDir, yamlAbs);
    const pipeRel = `infra/tinybird/pipes/${pipeName}.pipe`;
    const directImports = existsSync(join(rootDir, pipeRel)) ? [pipeRel] : [];
    byTestFile.set(rel, { file: rel, scope: "pipe", nodes: [fqn], directImports });
    recordInventory(byNode, fqn, "pipe", rel);
  }
}

export function buildTestMap(
  model: Pick<
    { elements: readonly ModelElement[]; links: readonly ModelLink[] },
    "elements" | "links"
  >,
  rootDir = repoRoot,
): TestMap {
  const byNode = new Map<string, NodeTestInventory>();
  const byTestFile = new Map<string, TestAttribution>();
  const owners = sourceOwners({
    elements: [...model.elements],
    links: [...model.links],
  });
  const kinds = new Map(model.elements.map(({ fqn, kind }) => [fqn, kind]));
  const elementIds = new Set(kinds.keys());
  const routeOwners = buildRouteFileOwners(model.elements, rootDir);

  const appsDir = join(rootDir, "apps");
  if (existsSync(appsDir)) {
    for (const appName of readdirSync(appsDir).sort()) {
      scanAppTests(appName, rootDir, owners, routeOwners, kinds, byNode, byTestFile);
    }
  }
  for (const [pkgName, pkgFqn] of [...packageElementTargets(model.elements)].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    scanPackageTests(pkgName, pkgFqn, rootDir, elementIds, byNode, byTestFile);
  }
  scanTinybirdTests(rootDir, elementIds, byNode, byTestFile);

  for (const entry of byNode.values()) {
    entry.unitTests.sort();
    entry.integrationTests.sort();
    entry.pipeTests.sort();
  }
  return {
    byNode,
    byTestFile,
    ownedSourceFiles: collectOwnedSourceFiles(model.elements, model.links, rootDir),
  };
}
