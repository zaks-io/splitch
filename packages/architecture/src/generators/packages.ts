import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generatedHeader } from "../c4";
import type { ModelElement } from "../model";
import { repoRoot, workerApps } from "../workspace";
import type { Generator } from "./generator";

interface PackageManifest {
  name: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const scope = "@splitch/";

export function packageEdges(
  apps: ReadonlyMap<string, PackageManifest>,
  elements: readonly ModelElement[],
): string[] {
  const modeled = new Set(elements.map(({ fqn }) => fqn));
  const appContainers = new Map([...apps].map(([container, { name }]) => [name, container]));
  const edges: string[] = [];
  for (const [source, { dependencies }] of apps) {
    if (!modeled.has(source)) throw new Error(`No modeled app container ${source}`);
    for (const name of Object.keys(dependencies ?? {}).filter((name) => name.startsWith(scope))) {
      const target =
        appContainers.get(name) ?? `splitch.shared-packages.${name.slice(scope.length)}`;
      if (!modeled.has(target)) {
        throw new Error(
          `${source} depends on ${name}. Add a library element for ${name} at ${target}.`,
        );
      }
      edges.push(`${source} -[uses]-> ${target}`);
    }
  }
  return edges.sort();
}

export function packagesGenerator(elements: readonly ModelElement[]): Generator {
  return {
    output: "model/packages.gen.c4",
    render() {
      const directories = { ...workerApps, cli: join(repoRoot, "apps/cli") };
      const apps = new Map(
        Object.entries(directories).map(([id, directory]) => {
          const manifest = JSON.parse(
            readFileSync(join(directory, "package.json"), "utf8"),
          ) as PackageManifest;
          return [`splitch.${id}`, manifest] as const;
        }),
      );
      return [
        generatedHeader("the Worker and CLI package.json files"),
        "model {",
        ...packageEdges(apps, elements).map((edge) => `  ${edge}`),
        "}",
        "",
      ].join("\n");
    },
  };
}
