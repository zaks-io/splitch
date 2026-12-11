import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { getRoute } from "@splitch/contracts";
import { createRepository, envScope } from "@splitch/db";
import { delegatedIdentityFrom, delegatedRequest } from "@splitch/worker-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ControlPlaneApiEnv } from "../src/env";
import { baseFlag } from "../src/flag-definition-test-harness";
import worker, { EvaluationEntrypoint } from "../src/index";
import { integrationDeliveryName } from "../src/integration-delivery-access";
import { resetDueWork } from "../src/scheduled-due-work-fixtures";
import { seedEnvironment } from "../src/test-seeds";
import { confirmPolicy } from "./approval-harness";
import { AUDIENCE, TENANT_A } from "./index-mcp-fixtures";
import { bearerFixture, SECRET } from "./personal-access-token-bearer-fixture";

const { appId, flagId, environmentId: environmentA } = TENANT_A;
const environmentB = "env_delivery_sibling";
const environmentWithoutInstallation = "env_delivery_no_installation";
const installationA = "11111111-1111-4111-8111-111111111111";
const installationB = "22222222-2222-4222-8222-222222222222";
const cloudflareInstallation = "33333333-3333-4333-8333-333333333333";
const appPath = `/apps/${appId}`;
const TINYBIRD_HOST = "tinybird.delivery.test";
let fixture: Awaited<ReturnType<typeof bearerFixture>>;

const coordinator = (environmentId: string) =>
  env.INTEGRATION_DELIVERY.getByName(integrationDeliveryName(appId, environmentId));
const alarmAt = (environmentId: string) =>
  runInDurableObject(coordinator(environmentId), (_instance, ctx) => ctx.storage.getAlarm());

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 3_600_000);
  await resetDueWork(env.DB);
  fixture = await bearerFixture({
    TINYBIRD_API_URL: `https://${TINYBIRD_HOST}`,
    TINYBIRD_APPROVAL_ARCHIVE_WRITE_TOKEN: "synthetic-audit-token",
  });
  await fixture.seed();
  for (const environmentId of [environmentB, environmentWithoutInstallation]) {
    await seedEnvironment(env.DB, { appId, environmentId, key: environmentId });
  }
  for (const environment of [environmentA, environmentB, environmentWithoutInstallation]) {
    await runInDurableObject(coordinator(environment), (_instance, ctx) => ctx.storage.deleteAll());
  }
});

afterEach(async () => {
  for (const environment of [environmentA, environmentB, environmentWithoutInstallation]) {
    await runInDurableObject(coordinator(environment), (_instance, ctx) =>
      ctx.storage.deleteAlarm(),
    );
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("wakes only the approved Flag Configuration's Environment and recovers a missed wake on cron", async () => {
  await env.DB.prepare(
    "UPDATE flag_configs SET enabled = 0 WHERE flag_id = ? AND environment_id = ?",
  )
    .bind(flagId, environmentA)
    .run();
  await enrollConvex(environmentA, installationA);
  await enrollConvex(environmentB, installationB);
  await bumpVersionWithoutWake(environmentB);
  await env.DB.prepare("UPDATE environments SET policy = ? WHERE id = ?")
    .bind(JSON.stringify(confirmPolicy), environmentA)
    .run();
  const deliveries = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 200 }),
  );
  mockOutbound(deliveries);

  const configPath = `${appPath}/envs/${environmentA}/flags/${flagId}/config`;
  const proposed = await mutate("PATCH", configPath, "delivery-approve-config", { enabled: true });
  expect(proposed.status).toBe(409);
  const { details } = (await proposed.json()) as { details: { approvalRequestId: string } };
  expect(await alarmAt(environmentA)).toBeNull();
  expect(await alarmAt(environmentB)).toBeNull();

  const reviewed = await mutate(
    "POST",
    `${appPath}/approval-requests/${details.approvalRequestId}/reviews`,
    "delivery-approve-review",
    { action: "approve_and_apply" },
  );
  expect(reviewed.status, JSON.stringify(await reviewed.json())).toBe(200);
  await vi.waitFor(async () => expect(await alarmAt(environmentA)).not.toBeNull());
  expect(await alarmAt(environmentB)).toBeNull();
  expect(deliveries).not.toHaveBeenCalled();

  await expect(runDurableObjectAlarm(coordinator(environmentA))).resolves.toBe(true);
  expect(deliveries).toHaveBeenCalledExactlyOnceWith(
    "https://alpha.convex.site/configuration",
    expect.any(Object),
  );
  expect(await deliveryState(installationA)).toBe("delivered");
  expect(await deliveryState(installationB)).toBe("pending");

  await withContext(async (ctx) => {
    await worker.scheduled(
      { cron: "* * * * *", scheduledTime: Date.now() } as ScheduledController,
      fixture.bindings,
      ctx,
    );
  });
  expect(await alarmAt(environmentB)).not.toBeNull();
  expect(deliveries).toHaveBeenCalledTimes(1);
  await expect(runDurableObjectAlarm(coordinator(environmentB))).resolves.toBe(true);
  expect(deliveries).toHaveBeenLastCalledWith(
    "https://sibling.convex.site/configuration",
    expect.any(Object),
  );
  expect(await deliveryState(installationB)).toBe("delivered");
});

it("wakes the Environments with new App-wide fanout work and skips delivery reads on App settings writes", async () => {
  await enrollConvex(environmentA, installationA);
  await enrollConvex(environmentB, installationB);
  await bumpVersionWithoutWake(environmentB);

  const statement = vi.spyOn(fixture.bindings.DB, "prepare");
  expect((await fixture.call("PATCH", appPath, { name: "Updated App name" })).status).toBe(200);
  expect(statement.mock.calls.map(([query]) => query).join("\n")).not.toMatch(
    /config_webhook_deliveries|cloudflare_config_deliveries/,
  );
  statement.mockRestore();
  expect(await alarmAt(environmentA)).toBeNull();
  expect(await alarmAt(environmentB)).toBeNull();

  mockOutbound();
  const updated = await mutate("PATCH", `${appPath}/flags/${flagId}`, undefined, {
    name: "Updated Flag name",
  });
  expect(updated.status).toBe(200);
  await vi.waitFor(async () => {
    expect(await alarmAt(environmentA)).not.toBeNull();
    expect(await alarmAt(environmentB)).not.toBeNull();
  });
  expect(await alarmAt(environmentWithoutInstallation)).toBeNull();
});

it("wakes Environments with new delivery work when creating a Flag, including the initial configurations", async () => {
  await enrollConvex(environmentA, installationA);
  await enrollConvex(environmentB, installationB);
  mockOutbound();

  const body = { ...baseFlag(appId), key: "delivery-new-flag" };
  const create = () => mutate("POST", `${appPath}/flags`, body.idempotency_key, body);
  const created = await create();
  expect(created.status, JSON.stringify(await created.json())).toBe(200);
  await vi.waitFor(async () => {
    expect(await alarmAt(environmentA)).not.toBeNull();
    expect(await alarmAt(environmentB)).not.toBeNull();
  });
  expect(await alarmAt(environmentWithoutInstallation)).toBeNull();

  await clearAlarm(environmentA);
  await clearAlarm(environmentB);
  expect((await create()).status).toBe(200);
  expect(await alarmAt(environmentA)).toBeNull();
  expect(await alarmAt(environmentB)).toBeNull();
});

it("wakes Cloudflare enrollment and terminal retry, and Convex rotation when it clears preparation backoff", async () => {
  await enrollConvex(environmentB, installationB);
  await bumpVersionWithoutWake(environmentB);
  const scope = envScope(appId, environmentB);
  const repository = createRepository(env.DB);
  const convex = await repository.convex.getInstallation(scope, installationB);
  if (!convex) throw new Error("Missing enrolled Convex installation");
  await env.DB.prepare(
    "UPDATE convex_installations SET preparation_retry_at = ? WHERE installation_id = ?",
  )
    .bind(new Date(Date.now() + 60_000).toISOString(), installationB)
    .run();

  const cloudflareBody = {
    installationId: cloudflareInstallation,
    endpoint: "https://alpha.workers.dev/integrations/splitch/configuration",
    pushSecret: "p".repeat(43),
  };
  const registerCloudflare = () =>
    evaluationCall("cloudflare_installations_create", environmentA, cloudflareBody);
  expect((await registerCloudflare()).status).toBe(200);
  expect(await alarmAt(environmentA)).not.toBeNull();
  expect(await alarmAt(environmentB)).toBeNull();

  await clearAlarm(environmentA);
  expect((await registerCloudflare()).status).toBe(200);
  expect(await alarmAt(environmentA)).toBeNull();
  await env.DB.prepare(
    "UPDATE cloudflare_config_deliveries SET state = 'terminal' WHERE installation_id = ?",
  )
    .bind(cloudflareInstallation)
    .run();
  expect((await registerCloudflare()).status).toBe(200);
  expect(await alarmAt(environmentA)).not.toBeNull();
  await clearAlarm(environmentA);

  const rotate = () =>
    evaluationCall(
      "convex_secret_rotations_create",
      environmentB,
      { rotationId: crypto.randomUUID(), webhookSecret: "r".repeat(43) },
      { installationId: installationB },
    );
  expect((await rotate()).status).toBe(200);
  expect(await alarmAt(environmentB)).not.toBeNull();
  expect(await alarmAt(environmentA)).toBeNull();
  expect(
    (await repository.convex.getInstallation(scope, installationB))?.secretFingerprint,
  ).not.toBe(convex.secretFingerprint);
});

async function clearAlarm(environment: string) {
  await runInDurableObject(coordinator(environment), (_instance, ctx) => ctx.storage.deleteAlarm());
}

async function enrollConvex(environmentId: string, installationId: string) {
  const receiver = environmentId === environmentA ? "alpha" : "sibling";
  const response = await evaluationCall("convex_installations_create", environmentId, {
    installationId,
    callbackUrl: `https://${receiver}.convex.site/configuration`,
    webhookSecret: "c".repeat(43),
  });
  expect(response.status).toBe(200);
  // The legacy installer parses this response strictly.
  expect(await response.json()).toEqual({
    installationId,
    appId,
    environmentId,
    environmentVersion: expect.any(Number),
    status: "active",
  });
  expect(await alarmAt(environmentId)).toBeNull();
}

async function evaluationCall(
  operation: string,
  environmentId: string,
  body: unknown,
  params?: Record<string, string>,
) {
  const route = getRoute(operation);
  if (!route) throw new Error(`Missing route ${operation}`);
  const identity = delegatedIdentityFrom(
    route,
    {
      kind: "api-key",
      id: "key_delivery",
      scopes: ["data-plane:evaluate"],
      orgId: null,
      appId,
      environmentId,
      authDoor: null,
    },
    params ?? {},
  );
  const request = delegatedRequest(route, identity, { body, params });
  return withContext((ctx) =>
    new EvaluationEntrypoint(ctx, env as ControlPlaneApiEnv).fetch(request),
  );
}

function mutate(method: string, path: string, key: string | undefined, body: object) {
  const request = new Request(`${AUDIENCE}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${SECRET}`,
      "content-type": "application/json",
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: JSON.stringify(key ? { ...body, idempotency_key: key } : body),
  });
  return withContext((ctx) => worker.fetch(request, fixture.bindings, ctx));
}

function mockOutbound(deliveries?: typeof fetch) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const { hostname } = new URL(String(input));
    if (hostname === TINYBIRD_HOST && typeof init?.body === "string") {
      return Response.json({ successful_rows: init.body.split("\n").length, quarantined_rows: 0 });
    }
    if (deliveries && /^(alpha|sibling)\.convex\.site$/.test(hostname))
      return deliveries(input, init);
    throw new Error(`Unexpected outbound host ${hostname}`);
  });
}

async function withContext<T>(invoke: (ctx: ExecutionContext) => Promise<T>): Promise<T> {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (promise) => pending.push(promise),
    passThroughOnException() {},
  } as ExecutionContext;
  const result = await invoke(ctx);
  await Promise.all(pending);
  return result;
}

function bumpVersionWithoutWake(environmentId: string) {
  return env.DB.prepare("UPDATE environments SET config_version = config_version + 1 WHERE id = ?")
    .bind(environmentId)
    .run();
}

function deliveryState(installationId: string) {
  return env.DB.prepare(
    "SELECT state FROM config_webhook_deliveries WHERE installation_id = ? ORDER BY environment_version DESC LIMIT 1",
  )
    .bind(installationId)
    .first("state");
}
