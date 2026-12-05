import { beforeAll, describe, expect, it } from "vitest";
import { apiSurfaces, publicDoor } from "./generators/api";
import { convexParent, convexTables } from "./generators/convex";
import { durableSchemas, sqliteTables } from "./generators/durable-objects";
import { kvBuilders, kvStorage } from "./generators/kv";
import { loadTinybirdProject, pipeInputs } from "./generators/tinybird-source";
import { loadModel, type ModelSnapshot, metadataList } from "./model";

function inventoryProblems(expected: readonly string[], modeled: readonly string[]): string[] {
  return [
    ...expected
      .filter((item) => !modeled.includes(item))
      .map((item) => `Missing from model: ${item}`),
    ...modeled
      .filter((item) => !expected.includes(item))
      .map((item) => `Missing from source: ${item}`),
  ];
}

let model: ModelSnapshot;
beforeAll(async () => {
  model = await loadModel();
});

const tinybird = "splitch.tinybird";
const elementNames = (kind: string, parent: string) =>
  model.elements
    .filter((element) => element.kind === kind && element.fqn.startsWith(`${parent}.`))
    .map((element) => element.fqn);

describe("Tinybird inventory", () => {
  it("models every datasource, pipe, and lineage relationship", () => {
    const { datasources, pipes } = loadTinybirdProject();
    const expectedElements = [...datasources, ...pipes].map(({ name }) => `${tinybird}.${name}`);
    expect(expectedElements.length).toBeGreaterThan(0);
    expect(
      inventoryProblems(expectedElements, [
        ...elementNames("datasource", tinybird),
        ...elementNames("pipe", tinybird),
      ]),
    ).toEqual([]);

    const expectedEdges = pipes.flatMap(({ name, inputs, target }) => [
      ...inputs.map((input) => `${tinybird}.${input} -> ${tinybird}.${name}`),
      ...(target ? [`${tinybird}.${name} -> ${tinybird}.${target}`] : []),
    ]);
    const modeledEdges = model.relationships
      .filter((relationship) => relationship.kind === "feeds")
      .map(({ source, target }) => `${source} -> ${target}`);
    expect(inventoryProblems(expectedEdges, modeledEdges)).toEqual([]);
  });

  it("names a new datasource or pipe absent from the model", () => {
    const modeled = [...elementNames("datasource", tinybird), ...elementNames("pipe", tinybird)];
    expect(
      inventoryProblems(
        [...modeled, `${tinybird}.new_events`, `${tinybird}.new_endpoint`],
        modeled,
      ),
    ).toEqual([
      "Missing from model: splitch.tinybird.new_events",
      "Missing from model: splitch.tinybird.new_endpoint",
    ]);
  });

  it("names an unknown lineage source", () => {
    expect(() =>
      pipeInputs(
        {
          path: "new_endpoint.pipe",
          name: "new_endpoint",
          text: "NODE results\nSQL >\n    SELECT * FROM missing_events\n",
        },
        new Set(["raw_events"]),
      ),
    ).toThrow("new_endpoint.pipe: unknown SQL source missing_events");
  });
});

describe("Durable Object SQLite inventory", () => {
  it("models the tables under their Durable Objects and detects obsolete tables", () => {
    const schemas = durableSchemas();
    const expected = schemas.flatMap(({ parents, tables }) =>
      parents.flatMap((parent) => tables.map(({ name }) => `${parent}.${name}`)),
    );
    expect(expected.length).toBeGreaterThan(0);
    const parents = model.elements.filter((element) => element.kind === "durableObject");
    for (const schema of schemas) {
      const instances = parents.filter(({ metadata }) => metadata.class === schema.className);
      expect(
        inventoryProblems(
          instances.map(({ fqn }) => fqn),
          schema.parents,
        ),
      ).toEqual([]);
    }
    const modeled = parents.flatMap(({ fqn }) => elementNames("table", fqn));
    expect(inventoryProblems(expected, modeled)).toEqual([]);
  });

  it("names a table added to a Durable Object schema", () => {
    const parent = "splitch.auth-api.abuse-rate-limit";
    const modeled = elementNames("table", parent);
    const tables = sqliteTables(["CREATE TABLE new_windows (key TEXT PRIMARY KEY)"]);
    expect(
      inventoryProblems([...modeled, ...tables.map(({ name }) => `${parent}.${name}`)], modeled),
    ).toEqual(["Missing from model: splitch.auth-api.abuse-rate-limit.new_windows"]);
  });
});

describe("Convex inventory", () => {
  it("models every table defined by the Convex Component", async () => {
    const expected = (await convexTables()).map(({ tableName }) => `${convexParent}.${tableName}`);
    expect(expected.length).toBeGreaterThan(0);
    expect(inventoryProblems(expected, elementNames("table", convexParent))).toEqual([]);
  });

  it("names a new Convex table", async () => {
    const tables = [...(await convexTables()), { tableName: "newClaims" }];
    const expected = tables.map(({ tableName }) => `${convexParent}.${tableName}`);
    expect(inventoryProblems(expected, elementNames("table", convexParent))).toEqual([
      "Missing from model: customer.convex.convex-component.newClaims",
    ]);
  });
});

describe("KV key family inventory", () => {
  it("models each key builder under the store that holds its value", async () => {
    const expected = (await kvBuilders()).map(({ name }) => `${kvStorage(name).parent}.${name}`);
    expect(expected.length).toBeGreaterThan(0);
    const modeled = model.elements.filter(({ kind }) => kind === "keyFamily").map(({ fqn }) => fqn);
    expect(inventoryProblems(expected, modeled)).toEqual([]);
  });

  it("names a key builder with no storage mapping", () => {
    expect(() => kvStorage("newCacheKey")).toThrow(
      "KV builder newCacheKey has no modeled namespace and value schema",
    );
  });
});

function modeledOperations(worker: string): string[] {
  return model.elements.flatMap((element) =>
    element.fqn.startsWith(`${publicDoor(worker)}.`)
      ? metadataList(element.metadata, "operations").map((id) => `${element.fqn}.${id}`)
      : [],
  );
}

describe("API inventory", () => {
  it("models each public operation under its declaring module and public fetch handler", async () => {
    const surfaces = await apiSurfaces();
    expect(surfaces.length).toBeGreaterThan(0);
    for (const { worker, modules } of surfaces) {
      const expected = modules.flatMap(({ name, routes }) =>
        routes.map(({ operationId }) => `${publicDoor(worker)}.${name}.${operationId}`),
      );
      expect(inventoryProblems(expected, modeledOperations(worker))).toEqual([]);
    }
  });

  it("names a new public operation absent from the model", () => {
    const worker = "evaluation-api";
    const modeled = modeledOperations(worker);
    const operation = "splitch.evaluation-api.public-door.routes-data-plane.sdk_new_operation";
    expect(inventoryProblems([...modeled, operation], modeled)).toEqual([
      `Missing from model: ${operation}`,
    ]);
  });
});
