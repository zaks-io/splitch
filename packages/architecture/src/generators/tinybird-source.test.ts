import { describe, expect, it } from "vitest";
import { pipeInputs } from "./tinybird-source";

const source = (sql: string) => ({
  name: "pipe",
  path: "pipes/pipe.pipe",
  text: `NODE main\nSQL >\n${sql
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n")}\n`,
});

describe("Tinybird pipe inputs", () => {
  it("treats every name in a WITH list as a CTE", () => {
    const sql = [
      "WITH first AS (SELECT * FROM raw_events),",
      "second AS (SELECT * FROM first)",
      "SELECT * FROM second JOIN run_snapshots USING run_id",
    ].join("\n");
    expect(pipeInputs(source(sql), new Set(["raw_events", "run_snapshots"]))).toEqual([
      "raw_events",
      "run_snapshots",
    ]);
  });

  it("still rejects a source that is no node, CTE, or project resource", () => {
    expect(() => pipeInputs(source("SELECT * FROM missing"), new Set(["raw_events"]))).toThrow(
      "pipes/pipe.pipe: unknown SQL source missing",
    );
  });
});
