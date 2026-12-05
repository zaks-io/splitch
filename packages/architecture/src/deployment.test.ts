import { describe, expect, it } from "vitest";
import {
  deploymentCoverageProblems,
  loadDeploymentTargets,
  loadWranglerTargets,
} from "./deployment";

describe("deployment coverage", () => {
  it("matches Worker instances to Wrangler targets in both directions", async () => {
    const wrangler = loadWranglerTargets();
    const model = await loadDeploymentTargets();
    expect(deploymentCoverageProblems(wrangler, model)).toEqual([]);
  });

  it("names the Worker and target when an instance is missing or unexpected", () => {
    const wrangler = [{ worker: "evaluation-api", target: "shared-preview" }];
    const model = [{ worker: "evaluation-api", target: "staging" }];
    expect(deploymentCoverageProblems(wrangler, model)).toEqual([
      "evaluation-api: shared-preview: Wrangler target has no Worker instance in the deployment model",
      "evaluation-api: staging: modeled Worker instance has no matching Wrangler target",
    ]);
  });
});
