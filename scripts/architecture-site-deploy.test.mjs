import assert from "node:assert/strict";
import test from "node:test";
import { deploymentCommands } from "./deploy-cloudflare-workers.mjs";
import { classifyProductionChanges, readWorkspacePackages } from "./lib/production-deploy-plan.mjs";

test("the architecture site deploys for its own changes, not for the Worker apps it checks", () => {
  assert.deepEqual(
    classifyProductionChanges(["packages/architecture/model/landscape.c4"]).workerPackages,
    ["@splitch/architecture"],
  );
  assert.deepEqual(classifyProductionChanges(["apps/marketing/src/index.ts"]).workerPackages, [
    "@splitch/marketing",
  ]);
});

test("the architecture site deploys through its package deploy task", () => {
  assert.deepEqual(
    deploymentCommands("production", ["@splitch/architecture"], readWorkspacePackages(".")),
    [
      [
        "turbo",
        "run",
        "deploy",
        "--filter=@splitch/architecture",
        "--",
        "--env",
        "production",
        "--strict",
      ],
    ],
  );
});
