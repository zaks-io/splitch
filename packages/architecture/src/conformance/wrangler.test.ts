import { describe, expect, it } from "vitest";
import { nonInheritableKeys, productionConfig } from "./wrangler";

describe("wrangler production config", () => {
  const nonInheritable = nonInheritableKeys();

  it("does not inherit top-level Durable Object bindings", () => {
    const durableObjects = { bindings: [{ name: "LEDGER", class_name: "Ledger" }] };
    const config = productionConfig(
      {
        name: "splitch-x",
        main: "src/index.ts",
        durable_objects: durableObjects,
        env: { production: { name: "splitch-x" } },
      },
      nonInheritable,
    );
    expect(config).not.toHaveProperty("durable_objects");
    expect(config.main).toBe("src/index.ts");
  });

  it("names an environment without its own name the way wrangler deploys it", () => {
    expect(
      productionConfig({ name: "splitch-x", env: { production: {} } }, nonInheritable).name,
    ).toBe("splitch-x-production");
    expect(
      productionConfig(
        { name: "splitch-x", env: { production: { name: "splitch-x" } } },
        nonInheritable,
      ).name,
    ).toBe("splitch-x");
  });
});
