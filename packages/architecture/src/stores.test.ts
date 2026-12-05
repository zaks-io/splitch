import { beforeAll, describe, expect, it } from "vitest";
import { loadModel, type ModelSnapshot } from "./model";
import { d1WriterProblems } from "./stores";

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
