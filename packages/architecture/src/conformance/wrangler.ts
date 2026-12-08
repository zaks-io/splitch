import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import ts from "typescript";
import { type WorkerName, workerApps, workerNames } from "../workspace";

const require = createRequire(import.meta.url);

export type Binding =
  | { kind: "kv"; name: string; namespaceId: string }
  | { kind: "d1"; name: string; database: string }
  | { kind: "r2"; name: string; bucket: string }
  | { kind: "queue"; name: string; queue: string }
  | { kind: "durableObject"; name: string; className: string; script: string | null }
  | { kind: "service"; name: string; script: string; entrypoint: string }
  | { kind: "rateLimiter"; name: string }
  | { kind: "assets"; name: string };

export interface QueueConsumer {
  queue: string;
  deadLetterQueue: string | null;
}

/** What one Worker's production deploy binds and serves, read from its wrangler config. */
export interface DeployedWorker {
  worker: WorkerName;
  script: string;
  main: string;
  hostnames: string[];
  crons: string[];
  bindings: Binding[];
  queueConsumers: QueueConsumer[];
}

type Json = Record<string, unknown>;

// Keys that configure the deploy but bind or serve nothing the model draws.
const UNMODELED_KEYS = new Set([
  "$schema",
  "compatibility_date",
  "compatibility_flags",
  "env",
  "exports",
  "migrations",
  "name",
  "observability",
  "placement",
  "secrets",
  "upload_source_maps",
  "vars",
  "workers_dev",
]);
const MODELED_KEYS = new Set([
  "assets",
  "d1_databases",
  "durable_objects",
  "kv_namespaces",
  "main",
  "queues",
  "r2_buckets",
  "ratelimits",
  "routes",
  "services",
  "triggers",
]);

const WRANGLER_CONFIG_MODULE = "@cloudflare/workers-utils/config";

/**
 * Keys a named environment does not inherit from the top level. The pinned wrangler's
 * `EnvironmentNonInheritable` type lists them, so this follows its version rather than a copied list.
 * Wrangler takes the type from its `@cloudflare/workers-utils/config` dependency, whose declaration
 * sits in a content-hashed chunk, so the type checker follows the export instead of a file path.
 * The JSON schema can't be used: `durable_objects` is a bare `$ref` there with no inheritance note.
 * https://developers.cloudflare.com/workers/wrangler/configuration/#non-inheritable-keys
 */
export function nonInheritableKeys(): Set<string> {
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    noEmit: true,
    skipLibCheck: true,
    types: [],
  };
  const configTypes = ts.resolveModuleName(
    WRANGLER_CONFIG_MODULE,
    require.resolve("wrangler/package.json"),
    options,
    ts.sys,
  ).resolvedModule?.resolvedFileName;
  if (configTypes === undefined) {
    throw new Error(`wrangler no longer resolves ${WRANGLER_CONFIG_MODULE}`);
  }
  const program = ts.createProgram([configTypes], options);
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(configTypes);
  const moduleSymbol = source && checker.getSymbolAtLocation(source);
  const exported = moduleSymbol
    ? checker.getExportsOfModule(moduleSymbol).find((s) => s.name === "EnvironmentNonInheritable")
    : undefined;
  if (exported === undefined) {
    throw new Error(`${configTypes} no longer exports EnvironmentNonInheritable`);
  }
  const declared =
    exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
  const keys = checker
    .getPropertiesOfType(checker.getDeclaredTypeOfSymbol(declared))
    .map((property) => property.name);
  if (!keys.includes("durable_objects")) {
    throw new Error(`${configTypes} EnvironmentNonInheritable is missing durable_objects`);
  }
  return new Set(keys);
}

/** Wrangler deploys an environment without its own name as "<name>-<environment>". */
function inheritedName(raw: Json, env: Json): Json {
  return "name" in env || typeof raw.name !== "string" ? {} : { name: `${raw.name}-production` };
}

/** The configuration wrangler deploys for `--env production`. */
export function productionConfig(raw: Json, nonInheritable: ReadonlySet<string>): Json {
  const env = (raw.env as Record<string, Json> | undefined)?.production;
  if (env === undefined)
    throw new Error(`wrangler config ${String(raw.name)} has no production env`);
  const effective: Json = {};
  for (const key of new Set([...Object.keys(raw), ...Object.keys(env)])) {
    const value = key in env ? env[key] : nonInheritable.has(key) ? undefined : raw[key];
    if (value !== undefined) effective[key] = value;
  }
  return { ...effective, ...inheritedName(raw, env) };
}

function list(value: unknown, what: string): Json[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${what} must be an array`);
  return value as Json[];
}

function text(entry: Json, key: string, what: string): string {
  const value = entry[key];
  if (typeof value !== "string" || value === "") throw new Error(`${what}.${key} must be a string`);
  return value;
}

function optionalText(entry: Json, key: string, what: string): string | null {
  return entry[key] === undefined ? null : text(entry, key, what);
}

function assertKnownKeys(worker: WorkerName, config: Json): void {
  const unknown = Object.keys(config).find(
    (key) => !UNMODELED_KEYS.has(key) && !MODELED_KEYS.has(key),
  );
  if (unknown === undefined) return;
  throw new Error(
    `${worker}: wrangler key "${unknown}" is not read by the architecture conformance check. Model ` +
      "what it binds, then teach packages/architecture/src/conformance/wrangler.ts to read it.",
  );
}

/** Reads one list-valued key, labeling errors with the Worker and key. */
function entries(worker: WorkerName, value: unknown, key: string) {
  const what = `${worker} production ${key}`;
  return list(value, what).map((entry) => ({
    text: (field: string) => text(entry, field, what),
    optionalText: (field: string) => optionalText(entry, field, what),
  }));
}

function bindingsOf(worker: WorkerName, config: Json): Binding[] {
  const queues = (config.queues ?? {}) as Json;
  const durableObjects = (config.durable_objects ?? {}) as Json;
  const assets = config.assets === undefined ? [] : [config.assets];
  return [
    ...entries(worker, config.kv_namespaces, "kv_namespaces").map((entry) => ({
      kind: "kv" as const,
      name: entry.text("binding"),
      namespaceId: entry.text("id"),
    })),
    ...entries(worker, config.d1_databases, "d1_databases").map((entry) => ({
      kind: "d1" as const,
      name: entry.text("binding"),
      database: entry.text("database_name"),
    })),
    ...entries(worker, config.r2_buckets, "r2_buckets").map((entry) => ({
      kind: "r2" as const,
      name: entry.text("binding"),
      bucket: entry.text("bucket_name"),
    })),
    ...entries(worker, queues.producers, "queues.producers").map((entry) => ({
      kind: "queue" as const,
      name: entry.text("binding"),
      queue: entry.text("queue"),
    })),
    ...entries(worker, durableObjects.bindings, "durable_objects").map((entry) => ({
      kind: "durableObject" as const,
      name: entry.text("name"),
      className: entry.text("class_name"),
      script: entry.optionalText("script_name"),
    })),
    ...entries(worker, config.services, "services").map((entry) => ({
      kind: "service" as const,
      name: entry.text("binding"),
      script: entry.text("service"),
      entrypoint: entry.optionalText("entrypoint") ?? "default",
    })),
    ...entries(worker, config.ratelimits, "ratelimits").map((entry) => ({
      kind: "rateLimiter" as const,
      name: entry.text("name"),
    })),
    ...entries(worker, assets, "assets").map((entry) => ({
      kind: "assets" as const,
      name: entry.text("binding"),
    })),
  ];
}

function hostnamesOf(worker: WorkerName, config: Json): string[] {
  for (const route of list(config.routes, `${worker} production routes`)) {
    if (route.custom_domain !== true) {
      throw new Error(
        `${worker}: only custom-domain routes are modeled, got ${JSON.stringify(route)}`,
      );
    }
  }
  return entries(worker, config.routes, "routes").map((route) => route.text("pattern"));
}

function cronsOf(worker: WorkerName, config: Json): string[] {
  const crons = (config.triggers as { crons?: unknown } | undefined)?.crons ?? [];
  if (!Array.isArray(crons) || crons.some((cron) => typeof cron !== "string")) {
    throw new Error(`${worker} production triggers.crons must be an array of strings`);
  }
  return crons as string[];
}

function deployedWorker(worker: WorkerName, config: Json, appDir: string): DeployedWorker {
  assertKnownKeys(worker, config);
  const what = `${worker} production config`;
  const queues = (config.queues ?? {}) as Json;
  return {
    worker,
    script: text(config, "name", what),
    main: join(appDir, text(config, "main", what)),
    hostnames: hostnamesOf(worker, config),
    crons: cronsOf(worker, config),
    bindings: bindingsOf(worker, config),
    queueConsumers: entries(worker, queues.consumers, "queues.consumers").map((entry) => ({
      queue: entry.text("queue"),
      deadLetterQueue: entry.optionalText("dead_letter_queue"),
    })),
  };
}

function parseJsonc(path: string): Json {
  const { config, error } = ts.parseConfigFileTextToJson(path, readFileSync(path, "utf8"));
  if (error !== undefined) {
    throw new Error(`${path}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`);
  }
  return config as Json;
}

export function loadDeployedWorkers(): DeployedWorker[] {
  const nonInheritable = nonInheritableKeys();
  return workerNames.map((worker) => {
    const appDir = workerApps[worker];
    const raw = parseJsonc(join(appDir, "wrangler.jsonc"));
    return deployedWorker(worker, productionConfig(raw, nonInheritable), appDir);
  });
}
