import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startManagedFleet } from "./local-e2e-fleet.mjs";
import { capturedChild, stopChild } from "./local-e2e-fleet-supervisor.mjs";

const registryRoot = resolve(import.meta.dirname, "../test-results/local-dev-registry");

async function registryFixture(context, { fail = false } = {}) {
  const health = createServer((_request, response) => response.end("ready"));
  await new Promise((done) => health.listen(0, "127.0.0.1", done));
  context.after(() => new Promise((done) => health.close(done)));
  mkdirSync(registryRoot, { recursive: true });
  const sibling = mkdtempSync(join(registryRoot, "sibling-"));
  const sentinel = join(sibling, "registry-entry");
  const report = join(sibling, "worker-registry");
  const stopped = join(sibling, "worker-stopped");
  writeFileSync(sentinel, "other fleet");
  context.after(() => rmSync(sibling, { recursive: true, force: true }));
  const workers = [
    {
      name: "registry-worker",
      command: process.execPath,
      origin: `http://127.0.0.1:${health.address().port}`,
      checkRunId: false,
      args: [
        "--input-type=module",
        "-e",
        `import { accessSync, writeFileSync } from "node:fs";
          import { join } from "node:path";
          const path = process.env.CLOUDFLARE_DEV_REGISTRY_PATH;
          const entry = join(path, "worker-entry");
          process.once("SIGTERM", () => setTimeout(() => {
            accessSync(entry);
            writeFileSync(${JSON.stringify(stopped)}, "stopped");
            process.exit(0);
          }, 50));
          writeFileSync(entry, "running");
          writeFileSync(${JSON.stringify(report)}, path);
          setInterval(() => {}, 1000);`,
      ],
    },
  ];
  if (fail) {
    workers.push({
      ...workers[0],
      name: "failing-worker",
      checkRunId: true,
      args: [
        "-e",
        `const { existsSync } = require("node:fs");
        setInterval(() => {
          if (existsSync(${JSON.stringify(report)})) process.exit(7);
        }, 10);`,
      ],
    });
  }
  return { runId: sibling, report, stopped, sentinel, workers };
}

function startStandalone(context, { runId, workers }) {
  const fleet = capturedChild([
    "--input-type=module",
    "-e",
    `import { runFleet } from "./scripts/local-e2e-fleet.mjs";
    await runFleet(${JSON.stringify(runId)}, {
      workers: ${JSON.stringify(workers)},
      readinessPort: 0,
      seed() {},
    });`,
  ]);
  context.after(async () => {
    if (fleet.child.exitCode === null && fleet.child.signalCode === null) await stopChild(fleet);
  });
  return fleet;
}

async function readRegistry(report) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const registry = existsSync(report) && readFileSync(report, "utf8");
    if (registry) return registry;
    await delay(25);
  }
  assert.fail("Worker did not report its registry");
}

function assertRegistryRemoved(fixture, registry) {
  assert.equal(readFileSync(fixture.stopped, "utf8"), "stopped");
  assert.equal(dirname(registry), registryRoot);
  assert.notEqual(registry, fixture.runId);
  assert.equal(existsSync(registry), false);
  assert.equal(readFileSync(fixture.sentinel, "utf8"), "other fleet");
}

test("the managed fleet removes its registry after stopping Workers", {
  timeout: 5000,
}, async (context) => {
  const fixture = await registryFixture(context);
  const fleet = await startManagedFleet(fixture.runId, { workers: fixture.workers, seed() {} });
  context.after(() => fleet.close());
  const registry = await readRegistry(fixture.report);
  await fleet.close();
  assertRegistryRemoved(fixture, registry);
});

test("SIGTERM removes the standalone fleet registry after stopping Workers", {
  timeout: 5000,
}, async (context) => {
  const fixture = await registryFixture(context);
  const fleet = startStandalone(context, fixture);
  const registry = await readRegistry(fixture.report);
  fleet.child.kill("SIGTERM");
  assert.equal((await fleet.completed).code, 0);
  assertRegistryRemoved(fixture, registry);
});

test("the managed fleet removes its registry after a Worker fails during startup", {
  timeout: 5000,
}, async (context) => {
  const fixture = await registryFixture(context, { fail: true });
  await assert.rejects(
    startManagedFleet(fixture.runId, { workers: fixture.workers, seed() {} }),
    /failing-worker (stopped unexpectedly|exited 7)/,
  );
  assertRegistryRemoved(fixture, await readRegistry(fixture.report));
});

test("the standalone fleet removes its registry after a Worker fails during startup", {
  timeout: 5000,
}, async (context) => {
  const fixture = await registryFixture(context, { fail: true });
  const fleet = startStandalone(context, fixture);
  const { code, stderr } = await fleet.completed;
  assert.equal(code, 1);
  assert.match(stderr, /failing-worker (stopped unexpectedly|exited 7)/);
  assertRegistryRemoved(fixture, await readRegistry(fixture.report));
});
