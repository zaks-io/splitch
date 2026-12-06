import { appScope, envScope } from "@splitch/db";
import { describe, expect, it } from "vitest";
import {
  createExperimentDraft,
  experimentFixture,
  makeExperimentRunHarness,
  startExperiment,
} from "../src/experiment-run-test-fixture";
import { request } from "../src/flag-definition-test-harness";
import { buildEvaluationEnvironmentSnapshot } from "../src/integration-snapshot";
import {
  measuredSnapshotBytes,
  reserveSnapshotCapacity,
  snapshotCapacityIssue,
} from "./environment-snapshot-capacity-fixture";
import { makePoolBindings } from "./pool-bindings";

describe("Environment snapshot capacity during Run Start", () => {
  it.each([
    { environmentKey: "dev", startBody: {} },
    { environmentKey: "prod", startBody: { review: { action: "approve_and_apply" } } },
  ])(
    "rolls back the Run and its live pointer in $environmentKey",
    async ({ environmentKey, startBody }) => {
      const ctx = await makeExperimentRunHarness(makePoolBindings);
      try {
        const fx = await experimentFixture(ctx, environmentKey);
        const experiment = await createExperimentDraft(ctx, fx, {
          key: "snapshot-capacity",
          allocation: { control: 50, treatment: 50 },
          segmentIds: [fx.segmentId],
        });
        const scope = envScope(fx.appId, fx.environmentId);
        await reserveSnapshotCapacity(ctx.h.bindings.d1, fx.environmentId, 1);
        const before = await ctx.repo.identity.getEnvironment(appScope(fx.appId), fx.environmentId);

        const response = await startExperiment(ctx, fx, experiment.id, startBody);
        const body = await response.text();
        const validation = {
          code: "VALIDATION_ERROR",
          details: { issues: [snapshotCapacityIssue] },
        };
        if (environmentKey === "prod") {
          expect(response.status, body).toBe(409);
          expect(JSON.parse(body)).toMatchObject({
            code: "APPROVAL_APPLICATION_FAILED",
            details: { applicationError: validation },
          });
        } else {
          expect(response.status, body).toBe(400);
          expect(JSON.parse(body)).toMatchObject(validation);
        }
        expect(await ctx.repo.experiments.getExperiment(scope, experiment.id)).toMatchObject({
          status: "draft",
          liveRunId: null,
        });
        const runs = await ctx.h.bindings.d1
          .prepare("SELECT id FROM runs WHERE experiment_id = ?")
          .bind(experiment.id)
          .all();
        expect(runs.results).toEqual([]);
        const after = await ctx.repo.identity.getEnvironment(appScope(fx.appId), fx.environmentId);
        expect(after?.configVersion).toBe(before?.configVersion);
      } finally {
        await ctx.h.bindings.dispose();
      }
    },
  );

  it("measures UTF-8 JSON with a Segment, a catalog and a live Run", async () => {
    const ctx = await makeExperimentRunHarness(makePoolBindings);
    try {
      const fx = await experimentFixture(ctx);
      const unicode = 'é😀"\\\n';
      const catalog = await request(
        ctx.h,
        "PATCH",
        `/apps/${fx.appId}/flags/${fx.flag.id}/variants/treatment`,
        fx.jwt,
        {
          description: unicode,
          idempotency_key: "snapshot_capacity_variant",
          review: { action: "approve_and_apply" },
        },
        "snapshot_capacity_variant",
      );
      expect(catalog.status, await catalog.clone().text()).toBe(200);
      const segment = await request(
        ctx.h,
        "PATCH",
        `/apps/${fx.appId}/segments/${fx.segmentId}`,
        fx.jwt,
        {
          idempotency_key: "snapshot_capacity_segment",
          conditions: [{ attribute: "region", operator: "eq", value: unicode }],
        },
        "snapshot_capacity_segment",
      );
      expect(segment.status, await segment.clone().text()).toBe(200);
      const targeting = await request(
        ctx.h,
        "PUT",
        `/apps/${fx.appId}/envs/${fx.environmentId}/flags/${fx.flag.id}/targeting-rules`,
        fx.jwt,
        {
          idempotency_key: "snapshot_capacity_targeting",
          targetingRules: [
            {
              id: "rule_unicode",
              flagId: fx.flag.id,
              priority: 0,
              conditions: [],
              segmentId: fx.segmentId,
              variantId: fx.flag.variants.find((variant) => variant.name === "treatment")?.id,
            },
          ],
        },
        "snapshot_capacity_targeting",
      );
      expect(targeting.status, await targeting.clone().text()).toBe(200);
      const experiment = await createExperimentDraft(ctx, fx, {
        key: "snapshot-utf8-parity",
        allocation: { control: 50, treatment: 50 },
        segmentIds: [fx.segmentId],
      });
      const started = await startExperiment(ctx, fx, experiment.id);
      expect(started.status, await started.clone().text()).toBe(200);

      const snapshot = await buildEvaluationEnvironmentSnapshot(
        ctx.repo,
        envScope(fx.appId, fx.environmentId),
        Number.MAX_SAFE_INTEGER,
      );
      expect(snapshot.runs[0]?.runNumber).toBe(1);
      expect(snapshot.flags[0]?.targetingRules[0]?.conditions).toEqual([
        { attribute: "region", operator: "eq", value: unicode },
      ]);
      const serialized = JSON.stringify(snapshot);
      const bytes = new TextEncoder().encode(serialized).byteLength;
      expect(bytes).toBeGreaterThan(serialized.length);
      const reservedDisableBytes = snapshot.flags.filter((flag) => flag.enabled).length;
      expect(await measuredSnapshotBytes(ctx.h.bindings.d1, fx.environmentId)).toBe(
        bytes + reservedDisableBytes,
      );
    } finally {
      await ctx.h.bindings.dispose();
    }
  });
});
