import { describe, expect, it } from "vitest";
import { flowProblems } from "./flows";
import { loadModel, type ModelSnapshot } from "./model";

const empty: ModelSnapshot = {
  elements: [],
  relationships: [],
  links: [],
  flows: [],
  journeys: [],
};

describe("5 Flows model coverage", () => {
  it("covers the deployed flow participants and backs forward steps with relationships", async () => {
    expect(flowProblems(await loadModel())).toEqual([]);
  });

  it.each([
    ["splitch.example", "worker", {}, "Worker"],
    ["splitch.panel", "webapp", {}, "Worker"],
    ["splitch.example.job", "component", { cron: "0 * * * *" }, "cron element"],
    ["splitch.queues.ingest", "queue", {}, "queue"],
    ["splitch.queues.ingest-dlq", "queue", {}, "queue"],
    ["splitch.example.writer", "durableObject", {}, "Durable Object"],
    ["splitch.kv.config", "kvNamespace", {}, "KV namespace"],
    ["splitch.r2.exports", "bucket", {}, "R2 bucket"],
    ["splitch.d1.example", "dataDomain", {}, "D1 data domain"],
    ["splitch.control-plane-api.public-door.routes-flags", "component", {}, "API route module"],
    ["splitch.evaluation-api.public-door.routes-ofrep", "component", {}, "API route module"],
  ] as const)("names an uncovered %s", (fqn, kind, metadata, category) => {
    expect(flowProblems({ ...empty, elements: [{ fqn, kind, metadata }] })).toEqual([
      `${fqn}: ${category} has no step in 5 Flows`,
    ]);
  });

  it("requires a route module step even when its public door participates", () => {
    const door = "splitch.control-plane-api.public-door";
    const fqn = `${door}.routes-flags`;
    const elements = [{ fqn, kind: "component", metadata: {} }];
    const relationships = [{ source: "client", target: door, kind: "calls", metadata: {} }];
    const steps = [
      { source: "client", target: door, label: "GET /flags", notes: "", response: false },
    ];
    expect(
      flowProblems({ ...empty, elements, relationships, flows: [{ id: "flow-example", steps }] }),
    ).toEqual([`${fqn}: API route module has no step in 5 Flows`]);
  });

  it.each(["pipe", "datasource"])("names an uncovered Tinybird %s used by a Worker", (kind) => {
    const target = "splitch.tinybird.example";
    const worker = { fqn: "splitch.example", kind: "worker", metadata: {} };
    const source = "splitch.example.job";
    const elements = [worker, { fqn: target, kind, metadata: {} }];
    const relationships = [
      { source: "client", target: source, kind: "calls", metadata: {} },
      { source, target, kind: "reads", metadata: {} },
    ];
    const steps = [
      { source: "client", target: source, label: "request", notes: "", response: false },
    ];
    expect(
      flowProblems({ ...empty, elements, relationships, flows: [{ id: "flow-example", steps }] }),
    ).toEqual([`${target}: Tinybird access target has no step in 5 Flows`]);
  });

  it("requires a step on a datasource named by a Tinybird deletion job", () => {
    const source = "splitch.analysis-api";
    const workspace = "splitch.tinybird";
    const fqn = `${workspace}.raw_events`;
    const elements = [
      { fqn: source, kind: "worker", metadata: {} },
      { fqn, kind: "datasource", metadata: {} },
    ];
    const relationships = [
      { source, target: workspace, kind: "writes", metadata: { datasources: ["raw_events"] } },
    ];
    const steps = [
      { source, target: workspace, label: "Run deletion job", notes: "", response: false },
    ];
    expect(
      flowProblems({ ...empty, elements, relationships, flows: [{ id: "flow-example", steps }] }),
    ).toEqual([`${fqn}: Tinybird access target has no step in 5 Flows`]);
  });

  it("requires the full RPC method name on a forward step into its entrypoint", () => {
    const target = "splitch.example.binding";
    const elements = [
      { fqn: target, kind: "entrypoint", metadata: { methods: ["purge", "complete"] } },
    ];
    const relationships = [{ source: "client", target, kind: "rpc", metadata: {} }];
    const steps = [
      { source: "client", target, label: "purge()", notes: "", response: false },
      { source: "client", target, label: "completeBatch()", notes: "", response: false },
      { source: "client", target, label: "complete()", notes: "", response: true },
    ];
    expect(
      flowProblems({ ...empty, elements, relationships, flows: [{ id: "flow-example", steps }] }),
    ).toEqual([`${target}.complete: RPC method has no incoming step in 5 Flows`]);
  });

  it("names an unbacked forward step and accepts a reverse response", () => {
    const relationships = [{ source: "api", target: "store", kind: "writes", metadata: {} }];
    const steps = [
      { source: "api.handler", target: "store.table", label: "INSERT", notes: "", response: false },
      { source: "store.table", target: "api.handler", label: "returns", notes: "", response: true },
      {
        source: "store.table",
        target: "api.handler",
        label: "unsolicited write",
        notes: "",
        response: false,
      },
    ];
    expect(
      flowProblems({ ...empty, relationships, flows: [{ id: "flow-example", steps }] }),
    ).toEqual([
      'flow-example: store.table -> api.handler ("unsolicited write") has no model relationship',
    ]);
  });
});
