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
  | { kind: "rateLimiter"; name: string; limit: number; period: number }
  | { kind: "assets"; name: string };

export interface QueueConsumer {
  queue: string;
  deadLetterQueue: string | null;
  maxBatchSize?: number;
  maxBatchTimeout?: number;
  maxConcurrency?: number;
  maxRetries?: number;
}

/** What one Worker's deploy binds and serves, read from its Wrangler config. */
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

function environments(raw: Json): Record<string, Json> {
  if (raw.env === undefined) return {};
  if (typeof raw.env !== "object" || raw.env === null || Array.isArray(raw.env)) {
    throw new Error(`wrangler config ${String(raw.name)}: env must be an object`);
  }
  return raw.env as Record<string, Json>;
}

/** Effective config for the top level or a named Wrangler environment. */
export function targetConfig(raw: Json, target: string, nonInheritable: ReadonlySet<string>): Json {
  if (target === "local") return raw;
  const env = environments(raw)[target];
  if (env === undefined)
    throw new Error(`wrangler config ${String(raw.name)} has no ${target} env`);
  const inherited = Object.fromEntries(
    Object.entries(raw).filter(([key]) => !nonInheritable.has(key)),
  );
  const effective = { ...inherited, ...env };
  // Wrangler appends the environment to a top-level name when the environment omits it.
  if (!("name" in env) && typeof raw.name === "string") effective.name = `${raw.name}-${target}`;
  return effective;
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

function integerAtLeast(value: unknown, what: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum) {
    throw new Error(`${what} must be an integer >= ${minimum}`);
  }
  return value;
}

function simpleRateLimit(entry: Json, what: string): { limit: number; period: number } {
  const simple = entry.simple;
  if (typeof simple !== "object" || simple === null || Array.isArray(simple)) {
    throw new Error(`${what}.simple must be an object`);
  }
  const config = simple as Json;
  return {
    limit: integerAtLeast(config.limit, `${what}.simple.limit`, 1),
    period: integerAtLeast(config.period, `${what}.simple.period`, 1),
  };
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
function entries(target: string, value: unknown, key: string) {
  const what = `${target} ${key}`;
  return list(value, what).map((entry) => ({
    raw: entry,
    what,
    text: (field: string) => text(entry, field, what),
    optionalText: (field: string) => optionalText(entry, field, what),
    optionalInteger: (field: string, minimum: number) =>
      entry[field] === undefined
        ? undefined
        : integerAtLeast(entry[field], `${what}.${field}`, minimum),
  }));
}

function bindingsOf(target: string, config: Json): Binding[] {
  const queues = (config.queues ?? {}) as Json;
  const durableObjects = (config.durable_objects ?? {}) as Json;
  const assets = config.assets === undefined ? [] : [config.assets];
  return [
    ...entries(target, config.kv_namespaces, "kv_namespaces").map((entry) => ({
      kind: "kv" as const,
      name: entry.text("binding"),
      namespaceId: entry.text("id"),
    })),
    ...entries(target, config.d1_databases, "d1_databases").map((entry) => ({
      kind: "d1" as const,
      name: entry.text("binding"),
      database: entry.text("database_name"),
    })),
    ...entries(target, config.r2_buckets, "r2_buckets").map((entry) => ({
      kind: "r2" as const,
      name: entry.text("binding"),
      bucket: entry.text("bucket_name"),
    })),
    ...entries(target, queues.producers, "queues.producers").map((entry) => ({
      kind: "queue" as const,
      name: entry.text("binding"),
      queue: entry.text("queue"),
    })),
    ...entries(target, durableObjects.bindings, "durable_objects").map((entry) => ({
      kind: "durableObject" as const,
      name: entry.text("name"),
      className: entry.text("class_name"),
      script: entry.optionalText("script_name"),
    })),
    ...entries(target, config.services, "services").map((entry) => ({
      kind: "service" as const,
      name: entry.text("binding"),
      script: entry.text("service"),
      entrypoint: entry.optionalText("entrypoint") ?? "default",
    })),
    ...entries(target, config.ratelimits, "ratelimits").map((entry) => ({
      kind: "rateLimiter" as const,
      name: entry.text("name"),
      ...simpleRateLimit(entry.raw, entry.what),
    })),
    ...entries(target, assets, "assets").map((entry) => ({
      kind: "assets" as const,
      name: entry.text("binding"),
    })),
  ];
}

function hostnamesOf(target: string, config: Json): string[] {
  for (const route of list(config.routes, `${target} routes`)) {
    if (route.custom_domain !== true) {
      throw new Error(
        `${target}: only custom-domain routes are modeled, got ${JSON.stringify(route)}`,
      );
    }
  }
  return entries(target, config.routes, "routes").map((route) => route.text("pattern"));
}

function cronsOf(target: string, config: Json): string[] {
  const crons = (config.triggers as { crons?: unknown } | undefined)?.crons ?? [];
  if (!Array.isArray(crons) || crons.some((cron) => typeof cron !== "string")) {
    throw new Error(`${target} triggers.crons must be an array of strings`);
  }
  return crons as string[];
}

function deployedWorker(worker: WorkerName, config: Json, env: string): DeployedWorker {
  assertKnownKeys(worker, config);
  const target = `${worker} ${env}`;
  const what = `${target} config`;
  const queues = (config.queues ?? {}) as Json;
  return {
    worker,
    script: text(config, "name", what),
    main: join(workerApps[worker], text(config, "main", what)),
    hostnames: hostnamesOf(target, config),
    crons: cronsOf(target, config),
    bindings: bindingsOf(target, config),
    queueConsumers: entries(target, queues.consumers, "queues.consumers").map((entry) => ({
      queue: entry.text("queue"),
      deadLetterQueue: entry.optionalText("dead_letter_queue"),
      maxBatchSize: entry.optionalInteger("max_batch_size", 1),
      maxBatchTimeout: entry.optionalInteger("max_batch_timeout", 0),
      maxConcurrency:
        entry.raw.max_concurrency === null
          ? undefined
          : entry.optionalInteger("max_concurrency", 1),
      maxRetries: entry.optionalInteger("max_retries", 0),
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

function loadWorkers(targets: (raw: Json) => string[]) {
  const nonInheritable = nonInheritableKeys();
  return workerNames.flatMap((worker) => {
    const raw = parseJsonc(join(workerApps[worker], "wrangler.jsonc"));
    return targets(raw).map((target) => ({
      target,
      ...deployedWorker(worker, targetConfig(raw, target, nonInheritable), target),
    }));
  });
}

export function loadDeployedWorkers(): DeployedWorker[] {
  return loadWorkers(() => ["production"]).map(({ target: _target, ...worker }) => worker);
}

export function loadWorkerTargets() {
  return loadWorkers((raw) => {
    const named = Object.keys(environments(raw));
    if (named.includes("local")) {
      throw new Error(
        `wrangler config ${String(raw.name)}: local is reserved for the top-level target`,
      );
    }
    return ["local", ...named];
  });
}
