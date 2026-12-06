import { appScope } from "@splitch/db";
import { expect, it } from "vitest";
import { setProdPolicy } from "../src/config-store-harness-core";
import {
  reserveSnapshotCapacity,
  snapshotCapacityIssue,
} from "./environment-snapshot-capacity-fixture";
import {
  h,
  ids,
  replaceRules,
  seedSegment,
  segmentRequest,
  segmentRule,
  useTargetingRuleSegmentsHarness,
} from "./targeting-rule-segments-harness";

useTargetingRuleSegmentsHarness();

it.each([false, true])("rejects an oversized Segment change with review=%s", async (review) => {
  const segmentId = "segment_capacity";
  await seedSegment(segmentId, "paid");
  expect(
    (await replaceRules(ids.environmentId, segmentRule(segmentId), "snapshot-capacity")).status,
  ).toBe(200);
  await setProdPolicy(h, {
    variantAvailability: "allow",
    targetingRolloutValue: review ? "confirm" : "allow",
    enabledState: "allow",
    startExperimentRun: "allow",
  });
  const scope = appScope(ids.appId);
  const before = await h.repo.flags.listSegmentsByIds(scope, [segmentId]);
  const beforeEnvironment = await h.repo.identity.getEnvironment(scope, ids.environmentId);
  await reserveSnapshotCapacity(h.d1, ids.environmentId, 1);
  h.nudges.length = 0;

  const response = await segmentRequest("PATCH", segmentId, {
    conditions: [{ attribute: "plan", operator: "eq", value: "abonné 😀" }],
    idempotency_key: "snapshot-capacity-segment",
    ...(review ? { review: { action: "approve_and_apply" } } : {}),
  });
  const body = await response.text();
  const validation = { code: "VALIDATION_ERROR", details: { issues: [snapshotCapacityIssue] } };
  if (review) {
    expect(response.status, body).toBe(409);
    expect(JSON.parse(body)).toMatchObject({
      code: "APPROVAL_APPLICATION_FAILED",
      details: { applicationError: validation },
    });
  } else {
    expect(response.status, body).toBe(400);
    expect(JSON.parse(body)).toMatchObject(validation);
  }
  expect(await h.repo.flags.listSegmentsByIds(scope, [segmentId])).toEqual(before);
  expect(await h.repo.identity.getEnvironment(scope, ids.environmentId)).toEqual(beforeEnvironment);
  expect(h.nudges).toEqual([]);
});
