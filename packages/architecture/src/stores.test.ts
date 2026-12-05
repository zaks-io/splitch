import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { loadModel, type ModelSnapshot } from "./model";
import { d1WriterProblems, demoReaperWriterProblems } from "./stores";

let model: ModelSnapshot;

beforeAll(async () => {
  model = await loadModel();
});

describe("D1 table writers", () => {
  it("models a Worker writer through DB for every D1 table", () => {
    expect(d1WriterProblems(model)).toEqual([]);
  });

  it("names the table when its writers are removed", () => {
    const table = "splitch.d1.experiments.run_srm_alarms";
    const relationships = model.relationships.map((relationship) =>
      relationship.target === table && relationship.kind === "writes"
        ? { ...relationship, kind: "reads" }
        : relationship,
    );
    expect(d1WriterProblems({ ...model, relationships })).toEqual([
      `${table}: no writes relationship with binding DB from inside a Worker`,
    ]);
  });
});

describe("Demo reaper D1 writers", () => {
  it("models a scheduled-jobs write through DB for every table in the reap plan", async () => {
    const require = createRequire(import.meta.url);
    const dbSource = dirname(require.resolve("@splitch/db"));
    const reaper = pathToFileURL(join(dbSource, "repo/identity-demo-reaper.ts"));
    const { DEMO_REAP_DELETE_ORDER }: { DEMO_REAP_DELETE_ORDER: readonly string[] } = await import(
      reaper.href
    );
    expect(DEMO_REAP_DELETE_ORDER.length).toBeGreaterThan(0);
    expect(demoReaperWriterProblems(model, DEMO_REAP_DELETE_ORDER)).toEqual([]);
  });

  it("requires a write through DB from scheduled-jobs even when other components write the table", () => {
    const source = "splitch.control-plane-api.scheduled-jobs";
    const relationships = model.relationships.map((edge) => {
      if (edge.source !== source) return edge;
      if (edge.target === "splitch.d1.flags.flag_configs") return { ...edge, kind: "reads" };
      if (edge.target === "splitch.d1.identity.environments") return { ...edge, metadata: {} };
      return edge;
    });
    const changed = { ...model, relationships };
    expect(d1WriterProblems(changed)).toEqual([]);
    expect(demoReaperWriterProblems(changed, ["flag_configs", "environments"])).toEqual([
      `${source}: no writes relationship with binding DB to reaped table flag_configs`,
      `${source}: no writes relationship with binding DB to reaped table environments`,
    ]);
  });
});
