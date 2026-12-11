import { describe, expect, it } from "vitest";
import { flowProblems } from "./flows";
import { loadModel, type ModelElement, type ModelSnapshot } from "./model";

const empty: ModelSnapshot = {
  elements: [],
  relationships: [],
  links: [],
  flows: [],
  journeys: [],
  scopedViews: [],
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

  it("does not require a step for an element retained only until its removal migration", () => {
    const fqn = "splitch.example.replay";
    const elements = [{ fqn, kind: "durableObject", metadata: {}, tags: ["retained"] }];
    expect(flowProblems({ ...empty, elements })).toEqual([]);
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

  it("requires a forward step involving each RPC method child", () => {
    const door = "splitch.example.binding";
    const purge = `${door}.purge`;
    const complete = `${door}.complete`;
    const elements = [
      { fqn: purge, kind: "component", metadata: { method: "purge" } },
      { fqn: complete, kind: "component", metadata: { method: "complete" } },
    ];
    const relationships = [{ source: "client", target: purge, kind: "rpc", metadata: {} }];
    const steps = [
      { source: "client", target: purge, label: "Purge the state", notes: "", response: false },
      { source: "client", target: complete, label: "Complete", notes: "", response: true },
    ];
    expect(
      flowProblems({ ...empty, elements, relationships, flows: [{ id: "flow-example", steps }] }),
    ).toEqual([`${complete}: RPC method has no forward step in 5 Flows`]);
  });

  it("accepts a scheduled job step into its RPC method child", () => {
    const source = "splitch.example.scheduled";
    const target = "splitch.example.binding.adoptRetention";
    const elements: ModelElement[] = [
      { fqn: source, kind: "component", metadata: { jobs: ["runRetention", "env.DO.prune"] } },
      { fqn: target, kind: "component", metadata: { method: "adoptRetention" } },
    ];
    const relationships = [{ source, target, kind: "rpc", metadata: {} }];
    const steps = [
      { source, target, label: "runRetention(): adoptRetention()", notes: "", response: false },
      { source, target, label: "env.DO.prune()", notes: "", response: false },
    ];
    expect(
      flowProblems({ ...empty, elements, relationships, flows: [{ id: "flow-example", steps }] }),
    ).toEqual([]);
  });

  it("requires each full scheduled job name on a forward step from its component", () => {
    const fqn = "splitch.example.scheduled";
    const elements = [{ fqn, kind: "component", metadata: { jobs: ["runArchive", "runReaper"] } }];
    const relationships = [
      { source: fqn, target: "store", kind: "writes", metadata: {} },
      { source: "other", target: fqn, kind: "calls", metadata: {} },
    ];
    const steps = [
      { source: fqn, target: "store", label: "runArchive()", notes: "", response: false },
      { source: fqn, target: "store", label: "runReaperBatch()", notes: "", response: false },
      { source: fqn, target: "store", label: "runReaper()", notes: "", response: true },
      { source: fqn, target: "store", label: "Delete rows", notes: "runReaper()", response: false },
      { source: "other", target: fqn, label: "runReaper()", notes: "", response: false },
    ];
    expect(
      flowProblems({ ...empty, elements, relationships, flows: [{ id: "flow-example", steps }] }),
    ).toEqual([`${fqn}.runReaper: scheduled job has no outgoing step in 5 Flows`]);
  });
});

describe("5 Flows relationship backing", () => {
  it("names an unbacked forward step and accepts a reverse response", () => {
    const relationships = [
      { source: "api.handler", target: "store.table", kind: "writes", metadata: {} },
    ];
    const steps = [
      { source: "api", target: "store", label: "INSERT", notes: "", response: false },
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

  it("does not let a relationship to a container back a step into one of its children", () => {
    const door = "splitch.control-plane-api.public-door";
    const relationships = [{ source: "cli.results", target: door, kind: "calls", metadata: {} }];
    const steps = [
      {
        source: "cli.results",
        target: `${door}.routes-privacy`,
        label: "POST",
        notes: "",
        response: false,
      },
      { source: "cli.results.query", target: door, label: "GET", notes: "", response: false },
    ];
    expect(
      flowProblems({ ...empty, relationships, flows: [{ id: "flow-example", steps }] }),
    ).toEqual([
      `flow-example: cli.results -> ${door}.routes-privacy ("POST") has no model relationship`,
      `flow-example: cli.results.query -> ${door} ("GET") has no model relationship`,
    ]);
  });

  it("requires a relationship from the route module used by the step", () => {
    const door = "splitch.control-plane-api.public-door";
    const relationships = [{ source: door, target: "authorization", kind: null, metadata: {} }];
    const steps = [
      {
        source: `${door}.routes-flags`,
        target: "authorization",
        label: "authorize",
        notes: "",
        response: false,
      },
    ];
    expect(
      flowProblems({ ...empty, relationships, flows: [{ id: "flow-example", steps }] }),
    ).toEqual([
      `flow-example: ${door}.routes-flags -> authorization ("authorize") has no model relationship`,
    ]);
  });

  it("does not back a route module's step with a sibling route module's relationship", () => {
    const door = "splitch.control-plane-api.public-door";
    const relationships = [
      { source: `${door}.routes-flags`, target: "store", kind: "writes", metadata: {} },
    ];
    const steps = [
      {
        source: `${door}.routes-privacy`,
        target: "store",
        label: "write",
        notes: "",
        response: false,
      },
    ];
    expect(
      flowProblems({ ...empty, relationships, flows: [{ id: "flow-example", steps }] }),
    ).toEqual([
      `flow-example: ${door}.routes-privacy -> store ("write") has no model relationship`,
    ]);
  });

  it("backs a step into a datasource named by a Tinybird deletion job", () => {
    const relationships = [
      {
        source: "job",
        target: "splitch.tinybird",
        kind: "writes",
        metadata: { datasources: ["raw_events"] },
      },
    ];
    const step = { source: "job", label: "delete", notes: "", response: false };
    const steps = [
      { ...step, target: "splitch.tinybird.raw_events" },
      { ...step, target: "splitch.tinybird.other_events" },
    ];
    expect(
      flowProblems({ ...empty, relationships, flows: [{ id: "flow-example", steps }] }),
    ).toEqual([
      'flow-example: job -> splitch.tinybird.other_events ("delete") has no model relationship',
    ]);
  });
});
