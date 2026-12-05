import { describe, expect, it } from "vitest";
import { journeyProblems } from "./journeys";
import { loadModel } from "./model";

const start = { source: "developer", target: "splitch.cli.login", label: "login", notes: "" };

describe("journey coverage", () => {
  it("covers the modeled routes, command groups, tools, and people", async () => {
    const { elements, journeys } = await loadModel();
    expect(journeys.length).toBeGreaterThan(40);
    expect(
      journeyProblems(
        elements,
        journeys.map(({ steps }) => steps),
      ),
    ).toEqual([]);
  });

  it("names a missing Panel route even if a child route is named", () => {
    const fqn = "splitch.control-panel.apps";
    expect(
      journeyProblems(
        [{ fqn, kind: "component", metadata: { routes: ["$orgSlug.$appSlug.$env"] } }],
        [[{ ...start, target: fqn, notes: "Opens `$orgSlug.$appSlug.$env.index`." }]],
      ),
    ).toEqual(['splitch.control-panel.apps: no journey step names route "$orgSlug.$appSlug.$env"']);
  });

  it("names an unreached CLI group even if its command appears in a note", () => {
    expect(
      journeyProblems(
        [{ fqn: "splitch.cli.context", kind: "component", metadata: { commands: ["context"] } }],
        [[{ ...start, notes: "Run `context` after signing in." }]],
      ),
    ).toEqual(["splitch.cli.context: no journey step targets this CLI command group"]);
  });

  it("names a missing CLI command even if a longer command is named", () => {
    const fqn = "splitch.cli.credentials";
    expect(
      journeyProblems(
        [
          {
            fqn,
            kind: "component",
            metadata: { commands: ["tokens revoke", "tokens revoke-all"] },
          },
        ],
        [[{ ...start, target: fqn, label: "Runs splitch tokens revoke-all." }]],
      ),
    ).toEqual(['splitch.cli.credentials: no journey step names command "tokens revoke"']);
  });

  it("names a missing CLI command when its name appears only as ordinary prose", () => {
    const fqn = "splitch.cli.context";
    expect(
      journeyProblems(
        [{ fqn, kind: "component", metadata: { commands: ["use", "health"] } }],
        [[{ ...start, target: fqn, label: "Checks health with splitch health before first use." }]],
      ),
    ).toEqual(['splitch.cli.context: no journey step names command "use"']);
  });

  it("names an unreached MCP tool area", () => {
    expect(
      journeyProblems(
        [
          {
            fqn: "splitch.mcp-server.flags",
            kind: "component",
            metadata: { tools: ["flags_list"] },
          },
        ],
        [[start]],
      ),
    ).toEqual(["splitch.mcp-server.flags: no journey step targets this MCP tool area"]);
  });

  it("names a person and an agent who appear only after the first step", () => {
    expect(
      journeyProblems(
        [
          { fqn: "end-user", kind: "person", metadata: {} },
          { fqn: "agent", kind: "agent", metadata: {} },
        ],
        [[start, { ...start, source: "end-user" }, { ...start, source: "agent" }]],
      ),
    ).toEqual(["end-user: starts no journey", "agent: starts no journey"]);
  });

  it("names an unreached Marketing route area", () => {
    expect(
      journeyProblems(
        [
          {
            fqn: "splitch.marketing.discovery",
            kind: "component",
            metadata: { routes: "llms[.]txt" },
          },
        ],
        [[start]],
      ),
    ).toEqual(["splitch.marketing.discovery: no journey step reaches this Marketing route area"]);
  });
});
