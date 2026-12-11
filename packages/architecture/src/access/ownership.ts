import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { type ModelSnapshot, within } from "../model";
import { repoPath } from "../workspace";
import { addToIndex, callableName, type SourceProgram } from "./program";

export function sourceLocation(node: ts.Node): string {
  const file = node.getSourceFile();
  const { line } = file.getLineAndCharacterOfPosition(node.getStart());
  return `${repoPath(file.fileName)}:${line + 1}`;
}

export function sourceError(node: ts.Node, message: string): Error {
  return new Error(`${sourceLocation(node)}: ${message}`);
}

export function enclosingFunction(node: ts.Node): ts.SignatureDeclaration | undefined {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) return parent;
  }
  return undefined;
}

export function sourceOwners({ elements, links }: Pick<ModelSnapshot, "elements" | "links">) {
  const executable = new Set(["worker", "webapp", "entrypoint", "component", "durableObject"]);
  const names = new Set(elements.filter(({ kind }) => executable.has(kind)).map(({ fqn }) => fqn));
  const owners = new Map<string, string[]>();
  for (const { owner, resolved } of links) {
    if (!resolved || !names.has(owner)) continue;
    const url = new URL(resolved);
    if (url.protocol !== "file:") continue;
    addToIndex(owners, resolve(fileURLToPath(url)) + decodeURIComponent(url.hash), owner);
  }

  return (scope: string, path: string, callables: readonly string[] = []) => {
    const candidates = [...callables.map((name) => `${path}#${name}`), ...directoriesFrom(path)];
    for (const key of candidates) {
      const matches = owners.get(key)?.filter((owner) => within(owner, scope));
      if (matches?.length) return [...new Set(matches)];
    }
    return [];
  };
}

function* directoriesFrom(path: string) {
  for (let key = path; ; key = dirname(key)) {
    yield key;
    if (dirname(key) === key) return;
  }
}

function* scopeNames(site: ts.Node) {
  for (let node = site.parent; node; node = node.parent) {
    if (ts.isFunctionLike(node)) {
      const name = callableName(node);
      if (name) yield name.getText();
    } else if (ts.isClassLike(node) && node.name) {
      yield node.name.text;
    }
  }
}

function* callers(site: ts.Node, uses: SourceProgram["uses"]) {
  for (let fn = enclosingFunction(site); fn; fn = enclosingFunction(fn)) {
    const { calls, references } = uses(fn);
    const sites = [...calls, ...references].filter((next) => enclosingFunction(next) !== fn);
    if (sites.length) yield sites;
  }
}

interface Attribution {
  owners: string[];
  errors: Error[];
}

export function ownershipAttribution(
  lookup: ReturnType<typeof sourceOwners>,
  scope: string,
  { uses }: SourceProgram,
) {
  function walk(site: ts.Node, seen: Set<ts.Node>): Attribution {
    if (seen.has(site)) return { owners: [], errors: [] };
    seen.add(site);
    const found = lookup(scope, site.getSourceFile().fileName, [...scopeNames(site)]);
    if (found.length === 1) return { owners: found, errors: [] };
    if (found.length > 1) {
      const message = `multiple linked components: ${found.join(", ")}`;
      return { owners: [], errors: [sourceError(site, message)] };
    }
    for (const sites of callers(site, uses)) {
      const paths = sites.map((next) => walk(next, seen));
      return {
        owners: paths.flatMap((path) => path.owners),
        errors: paths.flatMap((path) => path.errors),
      };
    }
    return { owners: [], errors: [sourceError(site, "no linked component for binding access")] };
  }

  return (site: ts.Node) => {
    const result = walk(site, new Set());
    if (result.errors.length === 0 && result.owners.length === 0) {
      result.errors.push(sourceError(site, "no linked component for binding access"));
    }
    return { owners: [...new Set(result.owners)], errors: result.errors };
  };
}

export function reachesWorker({ uses }: SourceProgram, directory: string) {
  const reachable = new Set<ts.Node>();
  function reached(site: ts.Node, visiting: Set<ts.Node>): boolean {
    if (site.getSourceFile().fileName.startsWith(`${directory}/`) || reachable.has(site))
      return true;
    if (visiting.has(site)) return false;
    visiting.add(site);
    const found = [...callers(site, uses)].flat().some((next) => reached(next, visiting));
    if (found) reachable.add(site);
    return found;
  }
  return (site: ts.Node) => reached(site, new Set());
}
