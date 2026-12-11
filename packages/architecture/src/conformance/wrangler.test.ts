import { describe, expect, it } from "vitest";
import { nonInheritableKeys, targetConfig } from "./wrangler";

describe("wrangler target config", () => {
  const nonInheritable = nonInheritableKeys();

  it("does not inherit top-level Durable Object bindings", () => {
    const durableObjects = { bindings: [{ name: "LEDGER", class_name: "Ledger" }] };
    const config = targetConfig(
      {
        name: "splitch-x",
        main: "src/index.ts",
        durable_objects: durableObjects,
        env: { production: { name: "splitch-x" } },
      },
      "production",
      nonInheritable,
    );
    expect(config).not.toHaveProperty("durable_objects");
    expect(config.main).toBe("src/index.ts");
  });

  it("names an environment without its own name the way wrangler deploys it", () => {
    expect(
      targetConfig({ name: "splitch-x", env: { preview: {} } }, "preview", nonInheritable).name,
    ).toBe("splitch-x-preview");
    expect(
      targetConfig(
        { name: "splitch-x", env: { production: { name: "splitch-x" } } },
        "production",
        nonInheritable,
      ).name,
    ).toBe("splitch-x");
  });
});
