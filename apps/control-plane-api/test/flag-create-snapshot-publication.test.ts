import { env } from "cloudflare:workers";
import { CONFIG_SNAPSHOT_LIVE_PATH, configSnapshotKey } from "@splitch/contracts";
import { appScope, createRepository } from "@splitch/db";
import { expect, it } from "vitest";
import { durableConfigStoreAccess } from "../src/config-store-access";
import { LIVE_UPDATE_CONTEXT_HEADER } from "../src/config-store-live-update-context";
import {
  appToken,
  createDefaultApp,
  makeAppForRepo,
  makeFlagDefinitionHarness,
  request,
} from "../src/flag-definition-test-harness";
import { runControlPlaneScheduled } from "../src/scheduled";
import { makePoolBindings } from "./pool-bindings";

it("guards a new subscriber and recovers a committed Flag by alarm when the request stops before resync", async () => {
  const h = await makeFlagDefinitionHarness(makePoolBindings);
  try {
    const {
      app,
      environments: [dev, prod],
    } = await createDefaultApp(h);
    if (!dev || !prod) throw new Error("Expected two Environments");
    const repo = createRepository(env.DB);
    const scope = { appId: app.id, environmentId: dev.id };
    const stub = env.CONFIG_STORE_WRITER.getByName(`${app.id}:${dev.id}`);
    const other = env.CONFIG_STORE_WRITER.getByName(`${app.id}:${prod.id}`);
    const socket = (
      await stub.fetch(`https://live.test${CONFIG_SNAPSHOT_LIVE_PATH}`, {
        headers: {
          upgrade: "websocket",
          [LIVE_UPDATE_CONTEXT_HEADER]: JSON.stringify({
            ...scope,
            version: 1,
            authentication: "control-plane",
            principalId: "evaluation-api",
          }),
        },
      })
    ).webSocket;
    if (!socket) throw new Error("Expected an Evaluation subscription");
    socket.accept();
    try {
      const nudge = Promise.withResolvers<{ environmentVersion: number }>();
      socket.addEventListener("message", (event) => nudge.resolve(JSON.parse(String(event.data))), {
        once: true,
      });
      const access = durableConfigStoreAccess(env.CONFIG_STORE_WRITER, env.CONFIG_STORE);
      let firstArm = true;
      let guarded = false;
      let committedAt = 0;
      let writeError: unknown;
      h.app = makeAppForRepo(
        h,
        {
          ...repo,
          flags: {
            ...repo.flags,
            async createFlag(...args) {
              const result = await repo.flags.createFlag(...args).catch((error: unknown) => {
                writeError = error;
                throw error;
              });
              if (!result.ok) {
                expect(result.reason).toBe("publication_changed");
                expect(
                  await repo.flags.getFlagByKey(appScope(app.id), "interrupted-flag"),
                ).toBeNull();
                guarded = true;
                return result;
              }
              committedAt = Date.now();
              const due = await repo.environmentSnapshotPublications.listDue(
                Math.ceil(committedAt / 1_000),
                10,
              );
              expect(due.map((item) => item.environmentId).sort()).toEqual(
                [dev.id, prod.id].sort(),
              );
              throw new Error("interrupted after the Flag's D1 commit");
            },
          },
        },
        {
          ...access,
          async armEnvironmentSnapshotPublication(input) {
            await access.armEnvironmentSnapshotPublication?.(input);
            if (firstArm) {
              firstArm = false;
              await other.readEnvironmentVersion({ appId: app.id, environmentId: prod.id });
            }
          },
        },
      );
      const jwt = await appToken(h, app.id);
      const create = () =>
        request(h, "POST", `/apps/${app.id}/flags`, jwt, {
          appId: app.id,
          name: "Interrupted Flag",
          key: "interrupted-flag",
          idempotency_key: "flag-create-interruption",
          variants: [{ name: "control", value: false, isDefault: true }],
        });
      const interrupted = await create();
      if (writeError) throw writeError;
      expect(interrupted.status, await interrupted.clone().text()).toBe(500);
      expect(guarded).toBe(true);
      expect(committedAt).toBeGreaterThan(0);
      const { environmentVersion } = await nudge.promise;
      expect(Date.now() - committedAt).toBeLessThan(5_000);
      const key = configSnapshotKey(app.id, dev.id, environmentVersion);
      expect(await env.CONFIG_STORE.get(key, "json")).toMatchObject({
        flags: [{ key: "interrupted-flag" }],
      });

      const replay = await create();
      expect(replay.status, await replay.clone().text()).toBe(200);
      const flag = await repo.flags.getFlagByKey(appScope(app.id), "interrupted-flag");
      expect(await replay.json()).toMatchObject({ id: flag?.id });
    } finally {
      socket.close(1000);
    }
  } finally {
    await h.bindings.dispose();
  }
});

it("sweeps committed Flag creation for Environments without a writer wake", async () => {
  const h = await makeFlagDefinitionHarness(makePoolBindings);
  try {
    const {
      app,
      environments: [environment],
    } = await createDefaultApp(h);
    if (!environment) throw new Error("Expected an Environment");
    const response = await request(h, "POST", `/apps/${app.id}/flags`, await appToken(h, app.id), {
      appId: app.id,
      name: "Cold Flag",
      key: "cold-flag",
      idempotency_key: "cold-flag",
      variants: [{ name: "control", value: false, isDefault: true }],
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const repo = createRepository(env.DB);
    const now = Date.now() + 1_000;
    expect(
      await repo.environmentSnapshotPublications.listDue(Math.floor(now / 1_000), 10),
    ).toContainEqual(expect.objectContaining({ environmentId: environment.id }));
    const pending: Promise<unknown>[] = [];
    runControlPlaneScheduled(
      { scheduledTime: now, cron: "* * * * *" } as ScheduledController,
      env,
      {
        waitUntil: (promise) => pending.push(promise),
      } as ExecutionContext,
    );
    await Promise.all(pending);
    expect(await repo.environmentSnapshotPublications.listDue(Math.floor(now / 1_000), 10)).toEqual(
      [],
    );
    const version = (await repo.identity.getEnvironment(appScope(app.id), environment.id))
      ?.configVersion;
    if (version === undefined) throw new Error("Expected a D1 Environment version");
    expect(
      await env.CONFIG_STORE.get(configSnapshotKey(app.id, environment.id, version), "json"),
    ).toMatchObject({ flags: [{ key: "cold-flag" }] });
  } finally {
    await h.bindings.dispose();
  }
});
