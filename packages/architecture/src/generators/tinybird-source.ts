import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { architectureDir, repoPath } from "../workspace";

interface Source {
  name: string;
  path: string;
  text: string;
}

interface Datasource extends Source {
  columns: Array<{ name: string; type: string }>;
  engine: Array<{ name: string; value: string }>;
}

const pipeTypes = {
  pipes: ["ENDPOINT", "INTERNAL"],
  materializations: ["MATERIALIZED"],
  copies: ["COPY"],
} as const;
type PipeFolder = keyof typeof pipeTypes;

interface Pipe extends Source {
  type: (typeof pipeTypes)[PipeFolder][number];
  inputs: string[];
  target?: string;
  mode?: string;
}

export interface TinybirdProject {
  datasources: Datasource[];
  pipes: Pipe[];
}

function files(folder: string, extension: string): Source[] {
  const directory = join(architectureDir, "../../infra/tinybird", folder);
  return readdirSync(directory)
    .filter((name) => name.endsWith(extension))
    .sort()
    .map((file) => ({
      name: file.slice(0, -extension.length),
      path: repoPath(join(directory, file)),
      text: readFileSync(join(directory, file), "utf8"),
    }));
}

function datasource(source: Source): Datasource {
  const schema = source.text.match(/^SCHEMA >\n((?:[ \t]+[^\n]+\n)+)/m)?.[1];
  if (!schema) throw new Error(`${source.path}: missing SCHEMA block`);
  return {
    ...source,
    columns: schema
      .trim()
      .split("\n")
      .filter((line) => !/^(--|#)/.test(line.trim()))
      .map((line) => {
        const column = line
          .trim()
          .match(/^`([^`]+)`\s+(.*?)(?=\s+`json:|\s+DEFAULT\b|\s+CODEC\b|,?$)/);
        if (!column?.[1] || !column[2])
          throw new Error(`${source.path}: unreadable column ${line}`);
        return { name: column[1], type: column[2] };
      }),
    engine: [...source.text.matchAll(/^(ENGINE\w*) "([^"]+)"$/gm)].map((match) => ({
      name: match[1] as string,
      value: match[2] as string,
    })),
  };
}

/** Named sources in authored SQL. Pipe-local NODEs shadow project resources. */
export function pipeInputs(source: Source, resources: ReadonlySet<string>): string[] {
  const nodes = new Set([...source.text.matchAll(/^NODE (\w+)$/gm)].map((match) => match[1]));
  const sql = [...source.text.matchAll(/^SQL >\n((?:[ \t]+[^\n]*\n|\n)+)/gm)]
    .map((match) => match[1])
    .join("\n")
    .replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|''|[^'])*'|{%[\s\S]*?%}/g, " ");
  if (!sql.trim()) throw new Error(`${source.path}: missing SQL block`);

  // Every name in a WITH list, so `WITH a AS (…), b AS (…)` declares both.
  const ctes = new Set(
    [...sql.matchAll(/(?:\bWITH|,)\s*(\w+)\s+AS\s*\(/gi)].map((match) => match[1]),
  );
  const inputs = new Set<string>();
  const sources = /\bARRAY\s+JOIN\b|\b(?:FROM|JOIN)\s+[`"]?(\w+)[`"]?(?!\w|\s*\()/gi;
  for (const [, name] of sql.matchAll(sources)) {
    if (!name || nodes.has(name) || ctes.has(name)) continue;
    if (!resources.has(name)) throw new Error(`${source.path}: unknown SQL source ${name}`);
    inputs.add(name);
  }
  return [...inputs].sort();
}

function pipe(source: Source, folder: PipeFolder, resources: ReadonlySet<string>): Pipe {
  const type = source.text.match(/^TYPE (\w+)$/m)?.[1]?.toUpperCase() ?? "INTERNAL";
  const allowed: readonly string[] = pipeTypes[folder];
  if (!allowed.includes(type)) throw new Error(`${source.path}: unexpected pipe type ${type}`);
  return {
    ...source,
    type: type as Pipe["type"],
    inputs: pipeInputs(source, resources),
    target: targetDatasource(source, type),
    mode: source.text.match(/^COPY_MODE (\w+)$/m)?.[1],
  };
}

function targetDatasource(source: Source, type: string): string | undefined {
  const directive = { COPY: "TARGET_DATASOURCE", MATERIALIZED: "DATASOURCE" }[type];
  if (!directive) return undefined;
  const target = source.text.match(new RegExp(`^${directive} (\\w+)$`, "m"))?.[1];
  if (!target) throw new Error(`${source.path}: missing ${directive}`);
  return target;
}

export function loadTinybirdProject(): TinybirdProject {
  const datasources = files("datasources", ".datasource").map(datasource);
  const folders = Object.keys(pipeTypes) as PipeFolder[];
  const pipeFiles = folders.flatMap((folder) =>
    files(folder, ".pipe").map((source) => ({ folder, source })),
  );
  const names = [
    ...datasources.map(({ name }) => name),
    ...pipeFiles.map(({ source }) => source.name),
  ];
  const resources = new Set(names);
  if (resources.size !== names.length) throw new Error("Tinybird has duplicate resource names");
  const datasourceNames = new Set(datasources.map(({ name }) => name));
  const pipes = pipeFiles.map(({ folder, source }) => pipe(source, folder, resources));
  for (const { path, target } of pipes) {
    if (target && !datasourceNames.has(target))
      throw new Error(`${path}: unknown datasource ${target}`);
  }
  return { datasources, pipes };
}
