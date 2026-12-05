import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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

/** Renders every generator and returns the outputs whose committed file differs. */
export async function staleOutputs(): Promise<Array<{ output: string; next: string }>> {
  const stale: Array<{ output: string; next: string }> = [];
  for (const generator of generators) {
    const next = await generator.render();
    if (current(join(architectureDir, generator.output)) !== next)
      stale.push({ output: generator.output, next });
  }
  return stale;
}

export async function writeOutputs(): Promise<string[]> {
  const stale = await staleOutputs();
  for (const { output, next } of stale) {
    const path = join(architectureDir, output);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, next);
  }
  return stale.map(({ output }) => output);
}
