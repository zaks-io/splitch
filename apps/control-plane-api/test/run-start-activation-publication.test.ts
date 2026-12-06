import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { activationConfigKey, configSnapshotKey } from "@splitch/contracts";
import { appScope, envScope } from "@splitch/db";
import { expect, it } from "vitest";
import { durableConfigStoreAccess } from "../src/config-store-access";
import {
  createExperimentDraft,
  experimentFixture,
  makeExperimentRunHarness,
  patchExperiment,
  startExperiment,
} from "../src/experiment-run-test-fixture";
import { makeAppForRepo } from "../src/flag-definition-test-harness";
import { makePoolBindings } from "./pool-bindings";

it.each(["dev", "prod"])(
  "keeps a committed %s Start out of Evaluation until Activation recovers",
  async (environmentKey) => {
    const ctx = await makeExperimentRunHarness(makePoolBindings);
    try {
      const fx = await experimentFixture(ctx, environmentKey);
      const experiment = await createExperimentDraft(ctx, fx, {
        key: "retry-activation",
        activationMetricId: fx.metricId,
        allocation: { control: 50, treatment: 50 },
      });
      const { appId, environmentId } = fx;
      const scope = envScope(appId, environmentId);
      const stub = env.CONFIG_STORE_WRITER.getByName(`${appId}:${environmentId}`);
      await stub.readEnvironmentVersion({ appId, environmentId });
      const activationKey = activationConfigKey(appId, environmentId);
      await env.CONFIG_STORE.put(activationKey, "{");
      ctx.h.app = makeAppForRepo(
        ctx.h,
        ctx.repo,
        durableConfigStoreAccess(env.CONFIG_STORE_WRITER, env.CONFIG_STORE),
        undefined,
        { onFault: () => {} },
      );
      const start = (id: string) =>
        startExperiment(ctx, fx, experiment.id, {
          idempotency_key: id,
          ...(environmentKey === "prod" ? { review: { action: "approve_and_apply" } } : {}),
        });
      const failed = await start("activation-retry-first");
      expect(environmentKey === "prod" ? [200, 500] : [500]).toContain(failed.status);
      const firstRun = (await ctx.repo.experiments.getExperiment(scope, experiment.id))?.liveRunId;
      if (!firstRun) throw new Error("Expected Start to commit in D1 before projection failed");
      if (environmentKey === "prod")
        expect(
          await env.DB.prepare(
            "SELECT status FROM approval_requests WHERE app_id = ? AND resulting_resource_id = ?",
          )
            .bind(appId, firstRun)
            .first("status"),
        ).toBe("applied");
      const firstVersion = (await ctx.repo.identity.getEnvironment(appScope(appId), environmentId))
        ?.configVersion;
      if (firstVersion === undefined) throw new Error("Expected a D1 Environment version");
      expect(
        await env.CONFIG_STORE.get(configSnapshotKey(appId, environmentId, firstVersion)),
      ).toBeNull();
      expect(await ctx.repo.environmentSnapshotPublications.listPendingActivations(scope)).toEqual([
        { experimentId: experiment.id, version: firstVersion },
      ]);
      const flagRead = { appId, environmentId, flagKey: fx.flag.key };
      await runInDurableObject(stub, async (instance) => {
        await expect(instance.readFlagConfigForEvaluation(flagRead)).rejects.toThrow(
          /Activation publication is pending/,
        );
      });

      const staged = await patchExperiment(ctx, fx, experiment.id, {
        stageForNextRun: true,
        allocation: { control: 45, treatment: 55 },
      });
      expect(staged.status, await staged.clone().text()).toBe(200);
      const superseding = await start("activation-retry-second");
      expect(environmentKey === "prod" ? [200, 500] : [500]).toContain(superseding.status);
      const secondRun = (await ctx.repo.experiments.getExperiment(scope, experiment.id))?.liveRunId;
      expect(secondRun).toEqual(expect.any(String));
      expect(secondRun).not.toBe(firstRun);
      const version = (await ctx.repo.identity.getEnvironment(appScope(appId), environmentId))
        ?.configVersion;
      if (version === undefined) throw new Error("Expected a D1 Environment version");
      const key = configSnapshotKey(appId, environmentId, version);
      expect(await env.CONFIG_STORE.get(key)).toBeNull();
      expect(await ctx.repo.environmentSnapshotPublications.listPendingActivations(scope)).toEqual([
        { experimentId: experiment.id, version },
      ]);

      await env.CONFIG_STORE.delete(activationKey);
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec("UPDATE environment_snapshot_retry SET retry_at = 0");
      });
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await env.CONFIG_STORE.get(activationKey, "json")).toMatchObject({
        data: {
          bindings: expect.arrayContaining([
            {
              experimentId: experiment.id,
              runId: firstRun,
              eventDefinitionId: "event_definition_signed_up",
              idType: "user",
            },
            {
              experimentId: experiment.id,
              runId: secondRun,
              eventDefinitionId: "event_definition_signed_up",
              idType: "user",
            },
          ]),
        },
      });
      expect(await env.CONFIG_STORE.get(key, "json")).toMatchObject({ runs: [{ id: secondRun }] });
      expect(await stub.readFlagConfigForEvaluation(flagRead)).toMatchObject({
        run: { id: secondRun },
      });
      expect(await ctx.repo.environmentSnapshotPublications.listPendingActivations(scope)).toEqual(
        [],
      );
    } finally {
      await ctx.h.bindings.dispose();
    }
  },
);
