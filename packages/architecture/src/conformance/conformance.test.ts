import { beforeAll, describe, expect, it } from "vitest";
import { appsWithWranglerConfig, workerNames } from "../workspace";
import { type ConformanceInputs, conformanceProblems } from "./check";
import { loadConformanceInputs } from "./load";
import type { Binding, DeployedWorker } from "./wrangler";

let real: ConformanceInputs;

beforeAll(async () => {
  real = await loadConformanceInputs();
});

function editWorker(
  name: DeployedWorker["worker"],
  edit: (worker: DeployedWorker) => DeployedWorker,
): ConformanceInputs {
  return {
    ...real,
    workers: real.workers.map((worker) => (worker.worker === name ? edit(worker) : worker)),
  };
}

function withBinding(name: DeployedWorker["worker"], binding: Binding): ConformanceInputs {
  return editWorker(name, (worker) => ({ ...worker, bindings: [...worker.bindings, binding] }));
}

describe("architecture model conformance", () => {
  it("checks every app that deploys with Wrangler", () => {
    expect(appsWithWranglerConfig()).toEqual([...workerNames].sort());
  });

  it("reads every deployed Worker and the model", () => {
    expect(real.workers.map((worker) => worker.script)).toContain("splitch-evaluation-api");
    expect(real.model.elements.length).toBeGreaterThan(100);
    expect(real.model.relationships.length).toBeGreaterThan(100);
  });

  it("models every production binding, Durable Object, queue, cron, hostname, and entrypoint", () => {
    expect(conformanceProblems(real)).toEqual([]);
  });

  it("reports a binding the model does not draw", () => {
    const inputs = withBinding("evaluation-api", {
      kind: "kv",
      name: "FEATURE_CACHE",
      namespaceId: "new",
    });
    expect(conformanceProblems(inputs)).toContain(
      'evaluation-api: binding FEATURE_CACHE (kv) is not modeled: add metadata { binding "FEATURE_CACHE" } ' +
        "to an element or relationship inside splitch.evaluation-api",
    );
  });

  it("reports a modeled binding that production no longer has", () => {
    const inputs = editWorker("auth-api", (worker) => ({
      ...worker,
      bindings: worker.bindings.filter((binding) => binding.name !== "JTI_CACHE"),
    }));
    expect(conformanceProblems(inputs)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^auth-api: splitch\.auth-api.* names binding JTI_CACHE, which production does not bind$/,
        ),
        "splitch.kv.jti-cache models KV binding JTI_CACHE, which no Worker binds",
      ]),
    );
  });

  it("reports a service binding that reaches a different entrypoint than the model draws", () => {
    const inputs = editWorker("mcp-server", (worker) => ({
      ...worker,
      bindings: worker.bindings.map((binding) =>
        binding.kind === "service"
          ? { ...binding, entrypoint: "SignedControlPanelEntrypoint" }
          : binding,
      ),
    }));
    expect(conformanceProblems(inputs)).toContain(
      "mcp-server: splitch.mcp-server.tool-dispatch -> splitch.control-plane-api.mcp-door.routes-account carries binding CONTROL_PLANE_API " +
        "but must point at splitch.control-plane-api.panel-door",
    );
  });

  it("reports a Durable Object class the model does not draw", () => {
    const inputs = withBinding("auth-api", {
      kind: "durableObject",
      name: "SIGNUP_LEDGER",
      className: "SignupLedgerDurableObject",
      script: null,
    });
    expect(conformanceProblems(inputs)).toContain(
      'auth-api: binding SIGNUP_LEDGER (durableObject) is not modeled: add metadata { binding "SIGNUP_LEDGER" } ' +
        "to an element or relationship inside splitch.auth-api",
    );
  });

  it("reports cron and hostname drift", () => {
    const inputs = editWorker("analysis-api", (worker) => ({
      ...worker,
      crons: ["*/5 * * * *"],
      hostnames: ["analysis.splitch.dev"],
    }));
    expect(conformanceProblems(inputs)).toEqual(
      expect.arrayContaining([
        "analysis-api: crons differ: model has 0 * * * *, production has */5 * * * *",
        "analysis-api: hostnames differ: model has none, production has analysis.splitch.dev",
      ]),
    );
  });

  it("reports a queue consumer with no delivers relationship", () => {
    const inputs = editWorker("analysis-api", (worker) => ({
      ...worker,
      queueConsumers: [{ queue: "splitch-raw-events", deadLetterQueue: null }],
    }));
    expect(conformanceProblems(inputs)).toContain(
      "analysis-api: consumes splitch-raw-events, but no delivers relationship runs from " +
        "splitch.queues.raw-events into splitch.analysis-api",
    );
  });

  it("reports a modeled dead-letter route production no longer configures", () => {
    const inputs = editWorker("event-ingest-api", (worker) => ({
      ...worker,
      queueConsumers: worker.queueConsumers.map((consumer) =>
        consumer.queue === "splitch-raw-events" ? { ...consumer, deadLetterQueue: null } : consumer,
      ),
    }));
    expect(conformanceProblems(inputs)).toContain(
      "splitch.queues.raw-events -> splitch.queues.raw-events-dlq draws a dead-letter route production does not configure",
    );
  });

  it("reports a dead-letter route to a queue with no production name", () => {
    const fqn = "splitch.queues.parked";
    const model = {
      ...real.model,
      elements: [...real.model.elements, { fqn, kind: "queue", metadata: {} }],
      relationships: [
        ...real.model.relationships,
        { source: "splitch.queues.raw-events", target: fqn, kind: null, metadata: {} },
      ],
    };
    expect(conformanceProblems({ ...real, model })).toEqual(
      expect.arrayContaining([
        `${fqn} is a queue with no metadata queue naming its production queue`,
        `splitch.queues.raw-events -> ${fqn} draws a dead-letter route production does not configure`,
      ]),
    );
  });

  it("reports an RPC method the model does not list", () => {
    const entrypoints = new Map(real.entrypoints);
    entrypoints.set("analysis-api", [
      {
        name: "ControlPlaneEntrypoint",
        methods: ["purgeAppIdentityAnalytics", "rebuildSnapshots"],
      },
      { name: "default", methods: [] },
    ]);
    expect(conformanceProblems({ ...real, entrypoints })).toContain(
      "analysis-api: ControlPlaneEntrypoint methods differ: model has purgeAppIdentityAnalytics, " +
        "production has purgeAppIdentityAnalytics, rebuildSnapshots",
    );
  });

  it("reports one KV binding name bound to two namespaces", () => {
    const inputs = editWorker("mcp-server", (worker) => ({
      ...worker,
      bindings: worker.bindings.map((binding) =>
        binding.kind === "kv" ? { ...binding, namespaceId: "other-namespace" } : binding,
      ),
    }));
    expect(conformanceProblems(inputs)).toContain(
      "KV binding SESSION_STORE points at more than one namespace",
    );
  });
});
