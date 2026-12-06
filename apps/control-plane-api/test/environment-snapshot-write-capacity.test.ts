import { env } from "cloudflare:workers";
import { appScope, createRepository, envScope } from "@splitch/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { durableConfigStoreAccess } from "../src/config-store-access";
import {
  appToken,
  baseFlag,
  createDefaultApp,
  createFlag,
  type FlagDefinitionHarness,
  makeAppForRepo,
  makeFlagDefinitionHarness,
  request,
} from "../src/flag-definition-test-harness";
import {
  reserveSnapshotCapacity,
  snapshotCapacityIssue,
} from "./environment-snapshot-capacity-fixture";
import { makePoolBindings } from "./pool-bindings";

let h: FlagDefinitionHarness;
beforeEach(async () => {
  h = await makeFlagDefinitionHarness(makePoolBindings);
});
afterEach(async () => {
  await h.bindings.dispose();
});

describe("Environment snapshot capacity during catalog writes", () => {
  it("lets a kill-switch disable commit at the snapshot limit", async () => {
    const repo = createRepository(env.DB);
    h.app = makeAppForRepo(
      h,
      repo,
      durableConfigStoreAccess(env.CONFIG_STORE_WRITER, env.CONFIG_STORE, { repo }),
    );
    const { app, environments } = await createDefaultApp(h);
    const jwt = await appToken(h, app.id);
    const dev = environments.find(({ key }) => key === "dev");
    if (!dev) throw new Error("Expected the dev Environment");
    const flag = await createFlag(h, app.id, jwt);
    const path = `/apps/${app.id}/envs/${dev.id}/flags/${flag.id}/config`;
    const enable = await request(h, "PATCH", path, jwt, {
      enabled: true,
      idempotency_key: "capacity-enable",
    });
    expect(enable.status, await enable.clone().text()).toBe(200);
    await reserveSnapshotCapacity(h.bindings.d1, dev.id, 0);
    const disable = await request(h, "PATCH", path, jwt, {
      enabled: false,
      idempotency_key: "capacity-disable",
    });
    expect(disable.status, await disable.clone().text()).toBe(200);
    const stored = await createRepository(h.bindings.d1).flags.getFlagConfig(
      envScope(app.id, dev.id),
      flag.id,
    );
    expect(stored?.enabled).toBe(false);
  });

  it("commits only one of two concurrent Flag creates whose combined size exceeds capacity", async () => {
    const { app, environments } = await createDefaultApp(h);
    const jwt = await appToken(h, app.id);
    const prod = environments.find(({ key }) => key === "prod");
    if (!prod) throw new Error("Expected the prod Environment");
    await reserveSnapshotCapacity(h.bindings.d1, prod.id, 600);
    const create = (key: string) =>
      request(h, "POST", `/apps/${app.id}/flags`, jwt, {
        ...baseFlag(app.id),
        key,
        idempotency_key: `snapshot-capacity-${key}`,
      });

    const results = await Promise.all([create("capacity-a"), create("capacity-b")]);
    const accepted = results.find((result) => result.status === 200);
    const refused = results.find((result) => result.status === 400);
    expect(accepted).toBeDefined();
    expect(refused).toBeDefined();
    expect(await refused?.json()).toMatchObject({ details: { issues: [snapshotCapacityIssue] } });
    const repo = createRepository(h.bindings.d1);
    const flags = await repo.flags.flags.findMany(appScope(app.id));
    expect(flags).toHaveLength(1);
    const [flag] = flags;
    if (!flag) throw new Error("Expected the committed Flag");
    expect(await repo.flags.listVariants(appScope(app.id), flag.id)).toHaveLength(2);
    for (const environment of environments) {
      expect(
        await repo.flags.getFlagConfig(envScope(app.id, environment.id), flag.id),
      ).not.toBeNull();
    }
  });

  it.each([false, true])("rolls back an oversized Variant edit with review=%s", async (review) => {
    const { app, environments } = await createDefaultApp(h);
    const jwt = await appToken(h, app.id);
    const prod = environments.find(({ key }) => key === "prod");
    if (!prod) throw new Error("Expected the prod Environment");
    const flag = await createFlag(h, app.id, jwt);
    const repo = createRepository(h.bindings.d1);
    const scope = appScope(app.id);
    await repo.flags.updateFlagConfig(envScope(app.id, prod.id), flag.id, {
      availableVariantNames: JSON.stringify(["control", "treatment"]),
    });
    const before = await repo.flags.getVariantByName(scope, flag.id, "treatment");
    const beforeVersion = await repo.identity.getEnvironment(scope, prod.id);
    await reserveSnapshotCapacity(h.bindings.d1, prod.id, 1);
    const response = await request(
      h,
      "PATCH",
      `/apps/${app.id}/flags/${flag.id}/variants/treatment`,
      jwt,
      {
        description: "Oversized description é😀",
        idempotency_key: "snapshot-capacity-variant",
        ...(review ? { name: "treatment-updated", review: { action: "approve_and_apply" } } : {}),
      },
    );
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
    expect(await repo.flags.getVariantByName(scope, flag.id, "treatment")).toEqual(before);
    expect(await repo.identity.getEnvironment(scope, prod.id)).toEqual(beforeVersion);
  });
});
