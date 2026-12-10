import { describe, expect, it } from "vitest";
import { parseCliArgs } from "./test-status-cli-args";

describe("parseCliArgs", () => {
  it("defaults to status and accepts a bare node FQN", () => {
    expect(parseCliArgs(["splitch.evaluation-api.evaluate", "--json"])).toEqual({
      command: "status",
      positionals: ["splitch.evaluation-api.evaluate"],
      json: true,
      withDependents: false,
      writeMcpOverlay: false,
      clear: false,
      filterStatus: null,
    });
  });

  it("parses verify with blast-radius and overlay flags", () => {
    expect(
      parseCliArgs([
        "verify",
        "splitch.analysis-api.results",
        "--with-dependents",
        "--write-mcp-overlay",
        "--json",
      ]),
    ).toEqual({
      command: "verify",
      positionals: ["splitch.analysis-api.results"],
      json: true,
      withDependents: true,
      writeMcpOverlay: true,
      clear: false,
      filterStatus: null,
    });
  });

  it("parses status filter and rejects invalid states", () => {
    expect(parseCliArgs(["status", "--status", "untested"]).filterStatus).toBe("untested");
    expect(() => parseCliArgs(["status", "--status", "bogus"])).toThrow(
      "--status must be one of: passing, failing, stale, untested",
    );
  });

  it("rejects unknown flags", () => {
    expect(() => parseCliArgs(["status", "--nope"])).toThrow("Unknown option: --nope");
  });
});
