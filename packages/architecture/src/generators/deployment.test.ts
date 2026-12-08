import { expect, it } from "vitest";
import type { DeployedWorker } from "../conformance/wrangler";
import { storageInstance } from "./deployment";

it("names an unmapped KV binding and its Wrangler target", () => {
  const worker: DeployedWorker = {
    worker: "evaluation-api",
    script: "splitch-evaluation-api-shared-preview",
    main: "src/index.ts",
    hostnames: [],
    crons: [],
    bindings: [],
    queueConsumers: [],
  };
  expect(() =>
    storageInstance(
      { kind: "kv", name: "UNKNOWN_KV", namespaceId: "example" },
      worker,
      [],
      "shared-preview",
      [],
    ),
  ).toThrow("shared-preview evaluation-api binding UNKNOWN_KV");
});
