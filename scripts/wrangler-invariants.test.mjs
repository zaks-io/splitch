import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseWranglerConfigFile } from "./lib/wrangler-config.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const ALL_TARGETS = ["local", "shared-preview", "production"];
const HOSTED_TARGETS = ["shared-preview", "production"];

const WORKER_WRANGLER_PATHS = {
  "control-plane-api": "apps/control-plane-api/wrangler.jsonc",
  "evaluation-api": "apps/evaluation-api/wrangler.jsonc",
  "event-ingest-api": "apps/event-ingest-api/wrangler.jsonc",
  "analysis-api": "apps/analysis-api/wrangler.jsonc",
  "auth-api": "apps/auth-api/wrangler.jsonc",
  "mcp-server": "apps/mcp-server/wrangler.jsonc",
  "control-panel": "apps/control-panel/wrangler.jsonc",
  marketing: "apps/marketing/wrangler.jsonc",
};

function loadConfig(worker) {
  return parseWranglerConfigFile(join(REPO_ROOT, WORKER_WRANGLER_PATHS[worker]));
}

function targetEntries(config, names = ALL_TARGETS) {
  return names.map((name) => {
    const target = name === "local" ? config : config.env?.[name];
    assert.ok(target, `missing Wrangler target "${name}"`);
    return [name, target];
  });
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

function readQueueMaxRetries() {
  const source = readFileSync(join(REPO_ROOT, "apps/event-ingest-api/src/queue-retry.ts"), "utf8");
  const match = source.match(/export const QUEUE_MAX_RETRIES\s*=\s*(\d+)/);
  assert.ok(match?.[1], "QUEUE_MAX_RETRIES constant not found in queue-retry.ts");
  return Number(match[1]);
}

function readRoutedInternalPaths() {
  const source = stripComments(
    readFileSync(join(REPO_ROOT, "apps/event-ingest-api/src/index.ts"), "utf8"),
  );
  const start = source.indexOf("const internalRoutes");
  const end = source.indexOf("\n};", start);
  assert.ok(start !== -1 && end !== -1, "event-ingest-api has no internalRoutes table");
  const paths = new Set();
  for (const [, key] of source.slice(start, end).matchAll(/\[(\w+)\]\s*:/g)) {
    const declaration = source.match(new RegExp(`const ${key} = "([^"]+)"`));
    assert.ok(declaration?.[1], `internalRoutes key ${key} declares no path`);
    paths.add(declaration[1]);
  }
  return paths;
}

function readEvaluationInternalSinkPaths() {
  const sinkDir = join(REPO_ROOT, "apps/evaluation-api/src");
  const sources = readdirSync(sinkDir)
    .filter((file) => file.endsWith(".ts") && !file.includes(".test") && !file.includes("fixtures"))
    .map((file) => readFileSync(join(sinkDir, file), "utf8"));
  const paths = new Set(
    sources
      .flatMap((source) => [...source.matchAll(/new URL\("(\/api\/internal\/[^"]+)"/g)])
      .flatMap(([, path]) => (path ? [path] : [])),
  );
  assert.ok(paths.size > 1, "expected Evaluation Worker to address multiple internal sink paths");
  return [...paths];
}

test("no Worker commits a declared required secret in vars", () => {
  for (const worker of Object.keys(WORKER_WRANGLER_PATHS)) {
    const config = loadConfig(worker);
    for (const [targetName, target] of targetEntries(config)) {
      const required = target.secrets?.required ?? [];
      const vars = target.vars ?? {};
      const leaked = required.filter((secret) => vars[secret] !== undefined);
      assert.deepEqual(
        leaked,
        [],
        `${worker} (${targetName}) commits required secret(s) in vars: ${leaked.join(", ")}`,
      );
    }
  }
});

test("auth-api restricts global fetch to public destinations and requires hosted auth secrets", () => {
  const config = loadConfig("auth-api");
  assert.ok(
    config.compatibility_flags?.includes("global_fetch_strictly_public"),
    "auth-api must enable global_fetch_strictly_public (SSRF guardrail)",
  );

  const hostedRequired = [
    "TURNSTILE_SECRET",
    "ACCESS_TOKEN_SECRET",
    "WORKOS_CLIENT_ID",
    "WORKOS_API_KEY",
    "WORKOS_JWKS_URI",
    "WORKOS_ISSUER",
  ];
  for (const [targetName, target] of targetEntries(config, HOSTED_TARGETS)) {
    const required = target.secrets?.required ?? [];
    for (const secret of hostedRequired) {
      assert.ok(required.includes(secret), `auth-api (${targetName}) must require ${secret}`);
    }
  }
});

test("analysis-api carries no auth verification or session store and keeps shared-preview cron-free", () => {
  const config = loadConfig("analysis-api");
  for (const [targetName, target] of targetEntries(config)) {
    const hasSessionStore = (target.kv_namespaces ?? []).some(
      (ns) => ns?.binding === "SESSION_STORE",
    );
    assert.equal(
      hasSessionStore,
      false,
      `analysis-api (${targetName}) must not bind SESSION_STORE`,
    );
    const vars = target.vars ?? {};
    for (const forbidden of ["AUTH_API_ORIGIN", "AUTH_JWKS_URI", "CONTROL_PLANE_ORIGIN"]) {
      assert.equal(
        vars[forbidden],
        undefined,
        `analysis-api (${targetName}) must not declare ${forbidden}`,
      );
    }
  }

  const previewCrons = config.env?.["shared-preview"]?.triggers?.crons ?? config.triggers?.crons;
  assert.deepEqual(
    previewCrons,
    [],
    "analysis-api shared-preview must not run scheduled snapshot refreshes",
  );
});

test("evaluation-api requires EVALUATION_PRIVACY_SALT on hosted targets and routes all internal sinks", () => {
  const config = loadConfig("evaluation-api");
  assert.equal(config.vars?.SPLITCH_PLATFORM_TARGET, "local");
  assert.equal(
    config.secrets?.required?.includes("EVALUATION_PRIVACY_SALT") ?? false,
    false,
    "evaluation-api local target must not require hosted EVALUATION_PRIVACY_SALT",
  );
  for (const [targetName, target] of targetEntries(config, HOSTED_TARGETS)) {
    assert.ok(
      target.secrets?.required?.includes("EVALUATION_PRIVACY_SALT"),
      `evaluation-api (${targetName}) must require EVALUATION_PRIVACY_SALT`,
    );
  }

  const routed = readRoutedInternalPaths();
  for (const path of readEvaluationInternalSinkPaths()) {
    assert.ok(
      routed.has(path),
      `${path} is addressed by evaluation-api but not routed by event-ingest-api`,
    );
  }
});

test("event-ingest-api keeps Queue retry parity, DLQ consumer/producer pairing, microbatch limits, and custom domains", () => {
  const config = loadConfig("event-ingest-api");
  const expectedRetries = readQueueMaxRetries();

  for (const [targetName, target] of targetEntries(config)) {
    const consumers = target.queues?.consumers ?? [];
    const producers = target.queues?.producers ?? [];
    assert.ok(consumers.length > 0, `event-ingest-api (${targetName}) declares no Queue consumers`);

    for (const consumer of consumers) {
      assert.equal(
        consumer.max_retries,
        expectedRetries,
        `event-ingest-api (${targetName}) ${consumer.queue} max_retries disagrees with QUEUE_MAX_RETRIES`,
      );
      assert.equal(
        consumer.dead_letter_queue,
        `${consumer.queue}-dlq`,
        `event-ingest-api (${targetName}) ${consumer.queue} must dead-letter to ${consumer.queue}-dlq`,
      );
      assert.ok(
        producers.some((producer) => producer.queue === consumer.dead_letter_queue),
        `event-ingest-api (${targetName}) must bind producer for ${consumer.dead_letter_queue}`,
      );
      assert.equal(
        consumer.max_batch_timeout,
        1,
        `event-ingest-api (${targetName}) ${consumer.queue} batch timeout drifted`,
      );
      assert.equal(
        consumer.max_concurrency,
        1,
        `event-ingest-api (${targetName}) ${consumer.queue} concurrency exceeds Tinybird RPS governor`,
      );
    }
  }

  for (const [targetName, target] of targetEntries(config, HOSTED_TARGETS)) {
    assert.equal(
      target.workers_dev,
      false,
      `event-ingest-api (${targetName}) must disable workers.dev fallback`,
    );
  }
});

test("control-plane-api dead-letters privacy jobs and requires hosted export URL signing secret", () => {
  const config = loadConfig("control-plane-api");
  for (const [targetName, target] of targetEntries(config)) {
    const privacyConsumer = (target.queues?.consumers ?? []).find((c) =>
      c.queue?.includes("privacy-jobs"),
    );
    assert.ok(privacyConsumer, `control-plane-api (${targetName}) missing privacy-jobs consumer`);
    assert.equal(
      privacyConsumer.dead_letter_queue,
      privacyConsumer.queue.replace("jobs", "jobs-dlq"),
      `control-plane-api (${targetName}) privacy-jobs consumer missing matching DLQ`,
    );
  }

  for (const [targetName, target] of targetEntries(config, HOSTED_TARGETS)) {
    assert.ok(
      target.secrets?.required?.includes("PRIVACY_EXPORT_URL_SECRET"),
      `control-plane-api (${targetName}) must require PRIVACY_EXPORT_URL_SECRET`,
    );
  }
});
