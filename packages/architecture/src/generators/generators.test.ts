import { describe, expect, it } from "vitest";
import { staleOutputs } from ".";

describe("generated model files", () => {
  it("match what the generators render from the code", async () => {
    const stale = (await staleOutputs()).map(({ output }) => output);
    expect(
      stale,
      "run `pnpm --filter @splitch/architecture generate` and commit the result",
    ).toEqual([]);
  });
});
