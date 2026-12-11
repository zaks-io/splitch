import { canonicalHash } from "@splitch/contracts";
import { createRepository, envScope } from "@splitch/db";
import { expect, it } from "vitest";
import { approvalTargetVersion } from "../src/approval-target";
import { ids } from "../src/config-store-harness-core";
import { makePoolHarness } from "./config-store-pool-harness";
import { countD1RoundTrips } from "./d1-round-trips";

it("keeps the Approval target hash and App/Environment boundaries in one read batch", async () => {
  const fixture = await makePoolHarness();
  const counted = countD1RoundTrips(fixture.d1);
  const repo = createRepository(counted.d1);
  const contexts = [
    { environmentId: ids.environmentId, changeTypes: ["enabled_state"], level: "allow" },
  ] as const;
  const target = { type: "flag_configuration", id: ids.configId } as const;

  expect(
    await approvalTargetVersion(repo, ids.appId, target, [
      { ...contexts[0], changeTypes: ["enabled_state"] },
    ]),
  ).toBe(
    await canonicalHash({
      flagConfigVersion: 1,
      policy: [{ environmentId: ids.environmentId, changeType: "enabled_state", level: "allow" }],
    }),
  );
  expect(counted.statements).toHaveLength(1);
  expect(counted.statements[0]).toHaveLength(2);

  for (const scope of [
    envScope(ids.otherAppId, ids.environmentId),
    envScope(ids.appId, ids.devEnvironmentId),
  ]) {
    const result = await repo.flags.readFlagConfigReviewContext(scope, ids.configId);
    expect(result.config).toBeNull();
    if (scope.appId === ids.otherAppId) {
      expect(result.environment).toBeNull();
      expect(await repo.flags.readFlagSnapshotInputs(scope, ids.flagId)).toBeNull();
    }
  }
});
