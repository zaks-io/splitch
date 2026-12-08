import { describe, expect, it } from "vitest";
import { loadModel, type ModelSnapshot } from "./model";
import { navigationProblems } from "./navigation";

const door = "splitch.auth-api.public-door";
const route = `${door}.routes-token`;
const handler = "splitch.auth-api.device-login";

const routed: ModelSnapshot = {
  elements: [
    { fqn: "splitch.auth-api", kind: "worker", metadata: {} },
    { fqn: door, kind: "entrypoint", metadata: {} },
    { fqn: route, kind: "component", metadata: {} },
    { fqn: handler, kind: "component", metadata: {} },
    { fqn: "splitch.cli", kind: "tool", metadata: {} },
    { fqn: "splitch.cli.login", kind: "component", metadata: {} },
  ],
  relationships: [{ source: route, target: handler, kind: null, metadata: {} }],
  links: [],
  flows: [],
  journeys: [],
  scopedViews: [
    { of: "splitch.auth-api", nodes: [door, handler], edges: 1 },
    { of: door, nodes: [door, route, handler], edges: 1 },
    { of: "splitch.cli", nodes: ["splitch.cli.login"], edges: 0 },
  ],
};

const step = (source: string, target: string, response = false) => ({
  source,
  target,
  label: "POST /oauth2/token",
  notes: "",
  response,
});

describe("diagram navigation", () => {
  it("routes callers past Worker doors, connects routes, and scopes every parent", async () => {
    expect(navigationProblems(await loadModel())).toEqual([]);
  });

  it("accepts a caller that reaches a route module", () => {
    const relationships = [
      ...routed.relationships,
      { source: "splitch.cli.login", target: route, kind: "calls", metadata: {} },
    ];
    expect(navigationProblems({ ...routed, relationships })).toEqual([]);
  });

  it("names a relationship from outside the Worker that stops at a routed door", () => {
    const relationships = [
      ...routed.relationships,
      { source: "splitch.cli.login", target: door, kind: "calls", metadata: {} },
    ];
    expect(navigationProblems({ ...routed, relationships })).toEqual([
      `splitch.cli.login -> ${door}: stops at ${door}; point at one of its children`,
    ]);
  });

  it("names flow and journey steps, including responses, that stop at a routed door", () => {
    const journeys = [
      {
        id: "journey-cli-login",
        steps: [step("splitch.cli.login", door), step(door, "splitch.cli.login", true)],
      },
    ];
    expect(navigationProblems({ ...routed, journeys })).toEqual([
      `journey-cli-login: splitch.cli.login -> ${door} ("POST /oauth2/token") stops at ${door}; use one of its children`,
      `journey-cli-login: ${door} -> splitch.cli.login ("POST /oauth2/token") stops at ${door}; use one of its children`,
    ]);
  });

  it("requires a child even when a flow step stays inside the Worker", () => {
    const flows = [{ id: "flow-token", steps: [step(door, handler)] }];
    expect(navigationProblems({ ...routed, flows })).toEqual([
      `flow-token: ${door} -> ${handler} ("POST /oauth2/token") stops at ${door}; use one of its children`,
    ]);
  });

  it("requires a leaf door with a relationship to have a scoped view", () => {
    const elements = routed.elements.filter(({ fqn }) => fqn !== route);
    const scopedViews = routed.scopedViews.filter(({ of }) => of !== door);
    const relationships = [{ source: door, target: handler, kind: null, metadata: {} }];
    const model = { ...routed, elements, scopedViews, relationships };
    expect(navigationProblems(model)).toEqual([
      `${door}: has relationships but no children or scoped view`,
    ]);
    expect(navigationProblems({ ...model, scopedViews: routed.scopedViews })).toEqual([]);
    expect(navigationProblems({ ...model, relationships: [] })).toEqual([]);
  });

  it("requires an RPC method child to reach a component of its Worker", () => {
    const method = `${door}.lookupToken`;
    const elements = routed.elements.map((element) =>
      element.fqn === route
        ? { ...element, fqn: method, metadata: { method: "lookupToken" } }
        : element,
    );
    const scopedViews = routed.scopedViews.map((view) => ({
      ...view,
      nodes: view.nodes.map((fqn) => (fqn === route ? method : fqn)),
    }));
    const relationships = [
      { source: method, target: "splitch.auth-api", kind: null, metadata: {} },
    ];
    expect(navigationProblems({ ...routed, elements, scopedViews, relationships })).toEqual([
      `${method}: reaches no component of splitch.auth-api; relate it to its handler`,
    ]);
  });

  it("names a route with no outgoing relationship", () => {
    expect(navigationProblems({ ...routed, relationships: [] })).toEqual([
      `${route}: reaches no component of splitch.auth-api; relate it to its handler`,
    ]);
  });

  it("names a route that reaches only a system outside its Worker", () => {
    const elements = [...routed.elements, { fqn: "workos", kind: "externalService", metadata: {} }];
    const relationships = [{ source: route, target: "workos", kind: "calls", metadata: {} }];
    expect(navigationProblems({ ...routed, elements, relationships })).toEqual([
      `${route}: reaches no component of splitch.auth-api; relate it to its handler`,
    ]);
  });

  it("names an element with children and no scoped view", () => {
    const scopedViews = routed.scopedViews.filter(({ of }) => of !== "splitch.cli");
    expect(navigationProblems({ ...routed, scopedViews })).toEqual([
      "splitch.cli: has children but no scoped view to open them",
    ]);
  });

  it("names a scoped view that hides one of its element's children", () => {
    const scopedViews = routed.scopedViews.map((view) =>
      view.of === door ? { ...view, nodes: [door, handler] } : view,
    );
    expect(navigationProblems({ ...routed, scopedViews })).toEqual([
      `${door}: no scoped view shows ${route}`,
    ]);
  });

  it("names a scoped view that draws none of its element's relationships", () => {
    const relationships = [
      ...routed.relationships,
      { source: "splitch.cli", target: route, kind: "calls", metadata: {} },
    ];
    expect(navigationProblems({ ...routed, relationships })).toEqual([
      "splitch.cli: its scoped views draw none of its relationships",
    ]);
  });
});
