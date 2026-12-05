import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { architectureDir } from "../workspace";
import { apiGenerator, apiViewsGenerator } from "./api";
import { convexGenerator } from "./convex";
import { d1Generator } from "./d1";
import { d1ViewsGenerator } from "./d1-views";
import { durableObjectsGenerator } from "./durable-objects";
import type { Generator } from "./generator";
import { kvGenerator } from "./kv";
import { tinybirdGenerator, tinybirdViewsGenerator } from "./tinybird";

const generators: readonly Generator[] = [
  d1Generator,
  d1ViewsGenerator,
  tinybirdGenerator,
  tinybirdViewsGenerator,
  durableObjectsGenerator,
  convexGenerator,
  kvGenerator,
  apiGenerator,
  apiViewsGenerator,
];

function current(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Committed `.gen.c4` files no generator claims, such as one a renamed generator left behind. */
export function orphanedOutputs(paths: readonly string[], claimed: ReadonlySet<string>): string[] {
  return paths.filter((path) => path.endsWith(".gen.c4") && !claimed.has(path)).sort();
}

function committedModelFiles(): string[] {
  const model = join(architectureDir, "model");
  return readdirSync(model, { recursive: true, encoding: "utf8" }).map((path) =>
    relative(architectureDir, join(model, path)).split("\\").join("/"),
  );
}

/**
 * Renders every generator and returns the outputs whose committed file differs. An orphaned
 * output has `next: null`: it should not exist, because LikeC4 would still publish its views.
 */
export async function staleOutputs(): Promise<Array<{ output: string; next: string | null }>> {
  const stale: Array<{ output: string; next: string | null }> = [];
  for (const generator of generators) {
    const next = await generator.render();
    if (current(join(architectureDir, generator.output)) !== next)
      stale.push({ output: generator.output, next });
  }
  const claimed = new Set(generators.map(({ output }) => output));
  return [
    ...stale,
    ...orphanedOutputs(committedModelFiles(), claimed).map((output) => ({ output, next: null })),
  ];
}

export async function writeOutputs(): Promise<string[]> {
  const stale = await staleOutputs();
  for (const { output, next } of stale) {
    const path = join(architectureDir, output);
    if (next === null) {
      rmSync(path);
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, next);
  }
  return stale.map(({ output }) => output);
}
