import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfigFileTextToJson } from "typescript";
import { describe, expect, it } from "vitest";

import { repoRoot, type WorkerName, workerApps, workerNames } from "./workspace";

const ALL_TARGETS = ["local", "shared-preview", "production"] as const;
const HOSTED_TARGETS = ["shared-preview", "production"] as const;

type TargetName = (typeof ALL_TARGETS)[number];

interface QueueConsumer {
  queue?: string;
  max_batch_timeout?: number;
  max_concurrency?: number;
  max_retries?: number;
  dead_letter_queue?: string;
}

interface WranglerTarget {
  compatibility_flags?: string[];
  durable_objects?: { bindings?: Array<{ name?: string; script_name?: string }> };
  kv_namespaces?: Array<{ binding?: string }>;
  r2_buckets?: Array<{ binding?: string; bucket_name?: string }>;
  routes?: Array<{ pattern?: string; custom_domain?: boolean }>;
  services?: Array<{ binding?: string; service?: string; entrypoint?: string }>;
  queues?: {
    producers?: Array<{ binding?: string; queue?: string }>;
    consumers?: QueueConsumer[];
  };
  secrets?: { required?: string[] };
  triggers?: { crons?: string[] };
  vars?: Record<string, unknown>;
  workers_dev?: boolean;
}

interface WranglerConfig extends WranglerTarget {
  env?: Record<string, WranglerTarget | undefined>;
}

function loadConfig(worker: WorkerName): WranglerConfig {
  const path = join(workerApps[worker], "wrangler.jsonc");
  const parsed = parseConfigFileTextToJson(path, readFileSync(path, "utf8"));
  if (parsed.error) throw new Error(`${path}: ${String(parsed.error.messageText)}`);
  return parsed.config as WranglerConfig;
}

function targetEntries(
  config: WranglerConfig,
  names: readonly TargetName[] = ALL_TARGETS,
): Array<[TargetName, WranglerTarget]> {
  return names.map((name) => [name, targetFor(config, name)]);
}

function targetFor(config: WranglerConfig, name: TargetName): WranglerTarget {
  const target = name === "local" ? config : config.env?.[name];
  if (!target) throw new Error(`missing Wrangler target "${name}"`);
  return target;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

function readQueueMaxRetries(): number {
  const source = readFileSync(join(repoRoot, "apps/event-ingest-api/src/queue-retry.ts"), "utf8");
  const match = source.match(/export const QUEUE_MAX_RETRIES\s*=\s*(\d+)\s*;/);
  if (!match?.[1]) {
    throw new Error("QUEUE_MAX_RETRIES must be a single integer literal in queue-retry.ts");
  }
  return Number(match[1]);
}

function readRoutedInternalPaths(): Set<string> {
  const source = stripComments(
    readFileSync(join(repoRoot, "apps/event-ingest-api/src/internal-routes.ts"), "utf8"),
  );
  const start = source.indexOf("export const internalRoutes");
  const end = source.indexOf("\n};", start);
  if (start === -1 || end === -1) throw new Error("event-ingest-api has no internalRoutes table");
  const paths = new Set<string>();
  for (const [, key] of source.slice(start, end).matchAll(/\[(\w+)\]\s*:/g)) {
    const declaration = source.match(new RegExp(`const\\s+${key}\\s*=\\s*"([^"]+)"`));
    if (!declaration?.[1]) throw new Error(`internalRoutes key ${key} declares no path`);
    paths.add(declaration[1]);
  }
  return paths;
}

function readEvaluationInternalSinkPaths(): string[] {
  const sinkDir = join(repoRoot, "apps/evaluation-api/src");
  const sources = readdirSync(sinkDir)
    .filter((file) => file.endsWith(".ts") && !file.includes(".test") && !file.includes("fixtures"))
    .map((file) => stripComments(readFileSync(join(sinkDir, file), "utf8")));
  const paths = new Set(
    sources
      .flatMap((source) => [...source.matchAll(/["'](\/api\/internal\/[^"']+)["']/g)])
      .flatMap(([, path]) => (path ? [path] : [])),
  );
  expect(paths.size).toBeGreaterThan(1);
  return [...paths];
}

function expectRequiredSecrets(
  worker: WorkerName,
  targetName: TargetName,
  target: WranglerTarget,
  names: readonly string[],
): void {
  const required = target.secrets?.required ?? [];
  for (const secret of names) {
    expect(required, `${worker} (${targetName}) must require ${secret}`).toContain(secret);
  }
}

function remoteBindingTargets(target: WranglerTarget): string[] {
  const services = (target.services ?? []).flatMap((s) => (s.service ? [s.service] : []));
  const durableObjects = (target.durable_objects?.bindings ?? []).flatMap((d) =>
    d.script_name ? [d.script_name] : [],
  );
  return [...services, ...durableObjects];
}

function expectRemoteTargetIsolation(worker: WorkerName, config: WranglerConfig): void {
  for (const [targetName, target] of targetEntries(config)) {
    for (const remote of remoteBindingTargets(target)) {
      const isPreviewScript = remote.endsWith("-shared-preview");
      expect(isPreviewScript, `${worker} (${targetName}) -> ${remote}`).toBe(
        targetName === "shared-preview",
      );
    }
  }
}

function expectEventIngestConsumers(target: WranglerTarget, expectedRetries: number): void {
  const consumers = target.queues?.consumers ?? [];
  const producers = target.queues?.producers ?? [];
  expect(consumers.length).toBeGreaterThan(0);

  for (const consumer of consumers) {
    expect(consumer.max_retries).toBe(expectedRetries);
    expect(consumer.dead_letter_queue).toBe(`${String(consumer.queue)}-dlq`);
    expect(producers.some((p) => p.queue === consumer.dead_letter_queue)).toBe(true);
    expect(consumer.max_batch_timeout).toBe(1);
    expect(consumer.max_concurrency).toBe(1);
  }
}

describe("Cross-worker Wrangler security and secret invariants", () => {
  it("never commits a declared required secret in vars on any Worker target", () => {
    for (const worker of workerNames) {
      const config = loadConfig(worker);
      for (const [targetName, target] of targetEntries(config)) {
        const required = target.secrets?.required ?? [];
        const vars = target.vars ?? {};
        const leaked = required.filter((secret) => vars[secret] !== undefined);
        expect(leaked, `${worker} (${targetName}) leaks required secrets in vars`).toEqual([]);
      }
    }
  });

  it("isolates cross-worker service and Durable Object targets between preview and production", () => {
    for (const worker of workerNames) {
      expectRemoteTargetIsolation(worker, loadConfig(worker));
    }

    const panel = loadConfig("control-panel");
    for (const [targetName, target] of targetEntries(panel)) {
      const expectedService =
        targetName === "shared-preview"
          ? "splitch-control-plane-api-shared-preview"
          : "splitch-control-plane-api";
      expect(target.services).toContainEqual({
        binding: "CONTROL_PLANE_API",
        service: expectedService,
        entrypoint: "SignedControlPanelEntrypoint",
      });
    }
  });

  it("restricts auth-api fetch to public destinations on every target and requires hosted auth secrets", () => {
    const config = loadConfig("auth-api");
    for (const [targetName, target] of targetEntries(config)) {
      const effectiveFlags = target.compatibility_flags ?? config.compatibility_flags ?? [];
      expect(effectiveFlags, `auth-api (${targetName}) compatibility_flags`).toContain(
        "global_fetch_strictly_public",
      );
    }

    for (const [targetName, target] of targetEntries(config, HOSTED_TARGETS)) {
      expectRequiredSecrets("auth-api", targetName, target, [
        "TURNSTILE_SECRET",
        "ACCESS_TOKEN_SECRET",
        "WORKOS_CLIENT_ID",
        "WORKOS_API_KEY",
        "WORKOS_JWKS_URI",
        "WORKOS_ISSUER",
      ]);
    }
  });

  it("keeps analysis-api auth-free, secret-backed, and cron-free in shared-preview", () => {
    const config = loadConfig("analysis-api");
    for (const [targetName, target] of targetEntries(config)) {
      const bindings = (target.kv_namespaces ?? []).map((ns) => ns.binding);
      expect(bindings).not.toContain("SESSION_STORE");
      expect(target.vars?.AUTH_API_ORIGIN).toBeUndefined();
      expect(target.vars?.AUTH_JWKS_URI).toBeUndefined();
      expect(target.vars?.CONTROL_PLANE_ORIGIN).toBeUndefined();
      expect(target.vars?.TINYBIRD_COPY_TOKEN).toBeUndefined();
      expect(target.secrets?.required ?? []).not.toContain("TINYBIRD_COPY_TOKEN");
      expectRequiredSecrets("analysis-api", targetName, target, [
        "TINYBIRD_READ_TOKEN",
        "TINYBIRD_DELETE_TOKEN",
      ]);
      if (targetName === "shared-preview") {
        expect(target.secrets?.required ?? []).not.toContain("TINYBIRD_SNAPSHOT_COPY_TOKEN");
      } else {
        expectRequiredSecrets("analysis-api", targetName, target, ["TINYBIRD_SNAPSHOT_COPY_TOKEN"]);
      }
    }

    const previewCrons = config.env?.["shared-preview"]?.triggers?.crons ?? config.triggers?.crons;
    expect(previewCrons).toEqual([]);
  });

  it("isolates control-plane-api privacy buckets, DLQs, and required secrets", () => {
    const config = loadConfig("control-plane-api");
    const privacyBuckets = new Set<string>();

    for (const [targetName, target] of targetEntries(config)) {
      expectRequiredSecrets("control-plane-api", targetName, target, [
        "TINYBIRD_RUN_SNAPSHOT_TOKEN",
        "TINYBIRD_APPROVAL_ARCHIVE_WRITE_TOKEN",
        "TINYBIRD_APPROVAL_ARCHIVE_READ_TOKEN",
      ]);

      const privacyConsumer = (target.queues?.consumers ?? []).find((c) =>
        c.queue?.includes("privacy-jobs"),
      );
      expect(privacyConsumer?.queue, `control-plane-api (${targetName}) privacy queue`).toEqual(
        expect.stringContaining("privacy-jobs"),
      );
      expect(privacyConsumer?.dead_letter_queue).toBe(
        privacyConsumer?.queue?.replace("jobs", "jobs-dlq"),
      );

      const bucket = target.r2_buckets?.find((b) => b.binding === "PRIVACY_EXPORTS")?.bucket_name;
      const expectedBucket =
        targetName === "production"
          ? "splitch-privacy-exports"
          : `splitch-privacy-exports-${targetName}`;
      expect(bucket).toBe(expectedBucket);
      if (bucket) privacyBuckets.add(bucket);
    }
    expect(privacyBuckets.size).toBe(ALL_TARGETS.length);
  });

  it("keeps the retired integration delivery mode out of every Control Plane target", () => {
    for (const [targetName, target] of targetEntries(loadConfig("control-plane-api"))) {
      expect(target.vars, targetName).not.toHaveProperty("INTEGRATION_DELIVERY_MODE");
    }
  });

  it("pins distinct hosted control-plane-api JWT trust roots and export signing secrets", () => {
    const config = loadConfig("control-plane-api");
    const authConfig = loadConfig("auth-api");

    for (const [targetName, target] of targetEntries(config, HOSTED_TARGETS)) {
      expectRequiredSecrets("control-plane-api", targetName, target, ["PRIVACY_EXPORT_URL_SECRET"]);
      const authOrigin = authConfig.env?.[targetName]?.vars?.AUTH_API_ORIGIN;
      expect(typeof authOrigin).toBe("string");
      expect(target.vars?.AUTH_JWKS_URI).toBe(`${String(authOrigin)}/.well-known/jwks.json`);
    }
    expect(config.env?.["shared-preview"]?.vars?.AUTH_JWKS_URI).not.toBe(
      config.env?.production?.vars?.AUTH_JWKS_URI,
    );
  });
});

describe("Evaluation and Event Ingest Wrangler runtime invariants", () => {
  it.each(ALL_TARGETS)("pairs the 16 Exposure shards and DLQs on %s", (name) => {
    const evaluation = targetFor(loadConfig("evaluation-api"), name);
    const ingest = targetFor(loadConfig("event-ingest-api"), name);
    const producers = evaluation.queues?.producers ?? [];
    const dlqs = ingest.queues?.producers ?? [];
    const prefix = name === "production" ? "splitch-raw-events" : `splitch-raw-events-${name}`;
    expect(producers.filter((p) => p.binding?.startsWith("RAW_EVENTS_QUEUE_"))).toHaveLength(16);
    expect(dlqs.filter((p) => p.binding?.startsWith("RAW_EVENTS_DLQ_"))).toHaveLength(16);
    for (let i = 0; i < 16; i++) {
      const queue = `${prefix}-${String(i).padStart(2, "0")}`;
      expect(producers).toContainEqual({ binding: `RAW_EVENTS_QUEUE_${i}`, queue });
      expect(dlqs).toContainEqual({ binding: `RAW_EVENTS_DLQ_${i}`, queue: `${queue}-dlq` });
      expect(ingest.queues?.consumers).toContainEqual(
        expect.objectContaining({ queue, max_batch_size: 100 }),
      );
    }
  });

  it("requires EVALUATION_PRIVACY_SALT on hosted evaluation-api and routes all internal sinks", () => {
    const config = loadConfig("evaluation-api");
    expect(config.vars?.SPLITCH_PLATFORM_TARGET).toBe("local");
    expect(config.secrets?.required ?? []).not.toContain("EVALUATION_PRIVACY_SALT");
    for (const [targetName, target] of targetEntries(config, HOSTED_TARGETS)) {
      expectRequiredSecrets("evaluation-api", targetName, target, ["EVALUATION_PRIVACY_SALT"]);
    }

    const routed = readRoutedInternalPaths();
    for (const path of readEvaluationInternalSinkPaths()) {
      expect([...routed], `${path} is not routed by event-ingest-api`).toContain(path);
    }
  });

  it("keeps event-ingest-api secrets, Queue retry/DLQ parity, microbatch limits, and custom domains", () => {
    const config = loadConfig("event-ingest-api");
    const expectedRetries = readQueueMaxRetries();

    for (const [targetName, target] of targetEntries(config)) {
      expectRequiredSecrets("event-ingest-api", targetName, target, [
        "SPLITCH_EVENT_INGEST_TOKEN",
        "TINYBIRD_INGEST_TOKEN",
        "TINYBIRD_READ_TOKEN",
        "TINYBIRD_COPY_TOKEN",
      ]);
      expectEventIngestConsumers(target, expectedRetries);
    }

    for (const [targetName, target] of targetEntries(config, HOSTED_TARGETS)) {
      expect(target.workers_dev).toBe(false);
      const expectedHost =
        targetName === "shared-preview" ? "ingest.preview.splitch.dev" : "ingest.splitch.dev";
      expect(target.routes).toEqual([{ pattern: expectedHost, custom_domain: true }]);
    }
  });
});
