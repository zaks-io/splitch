import { describe, expect, it } from "vitest";
import { orphanedOutputs, staleOutputs } from ".";

describe("generated model files", () => {
  it("match what the generators render from the code", async () => {
    const stale = (await staleOutputs()).map(({ output }) => output);
    expect(
      stale,
      "run `pnpm --filter @splitch/architecture generate` and commit the result",
    ).toEqual([]);
  });

  it("names a generated file no generator claims", () => {
    const claimed = new Set(["model/data/d1.gen.c4"]);
    const paths = ["model/data/d1.gen.c4", "model/views/data/old.gen.c4", "model/clients.c4"];
    expect(orphanedOutputs(paths, claimed)).toEqual(["model/views/data/old.gen.c4"]);
  });
});
