import { ConvexInstallationStatusSchema } from "@splitch/contracts";
import { createRepository, envScope } from "@splitch/db";
import { createLocalD1, type LocalD1 } from "@splitch/db/test-d1-pool";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { createApp } from "./app";
import { dispatchConvexWebhooks } from "./convex-webhook-dispatch";
import { coordinatorDeliveryPolicy } from "./integration-delivery-limits";
import { signIntegrationPayload } from "./integration-secret";
import { allowLimiter } from "./test-constants";
import { seedEnvironment, seedOrgApp } from "./test-seeds";

const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
// Same key version label, different key: the production failure on installations whose stored
// secret was sealed before the key changed.
const REPLACED_KEY = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const FAILED_AT = new Date("2099-01-01T00:00:00.000Z");
const AFTER_RETRY = new Date("2099-01-01T01:00:00.000Z");
const BODY = {
  installationId: "00000000-0000-4000-8000-000000000001",
  callbackUrl: "https://example.convex.site/configuration",
  webhookSecret: "s".repeat(43),
  callbackVerification: "hmac-sha256" as const,
};
const PATH = "/api/integrations/convex/installations";
let local: LocalD1;
let repo: ReturnType<typeof createRepository>;
let app: ReturnType<typeof createApp>;
let consoleError: MockInstance<typeof console.error>;

beforeEach(async () => {
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  local = await createLocalD1();
  await seedOrgApp(local.d1, {
    orgId: "org",
    orgName: "Org",
    appId: "app",
    appName: "App",
    appKey: "app",
  });
  await seedEnvironment(local.d1, { appId: "app", environmentId: "env", key: "dev" });
  repo = createRepository(local.d1, vi.fn());
  app = createApp({
    door: "binding",
    repo,
    rateLimiter: allowLimiter,
    authResolver: async () => ({
      ok: true,
      principal: {
        kind: "api-key",
        id: "key",
        orgId: null,
        appId: "app",
        environmentId: "env",
        scopes: ["data-plane:evaluate", "data-plane:write"],
        authDoor: null,
      },
    }),
    convex: {
      webhookKek: KEY,
      webhookKeyVersion: "v1",
      now: () => new Date("2026-10-25T08:00:00.000Z"),
      fetcher: async (_url, init) => {
        const { installationId, challenge } = JSON.parse(init?.body as string);
        const hex = await signIntegrationPayload(
          BODY.webhookSecret,
          `callback.verify:${installationId}:${challenge}`,
        );
        return new Response(null, { status: 204, headers: { "splitch-callback-proof": hex } });
      },
    },
  });
  await register();
  await changeConfig();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await local.dispose();
});

async function register() {
  const response = await app.request(PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(BODY),
  });
  expect(response.status).toBe(200);
}
async function health() {
  const response = await app.request(`${PATH}/${BODY.installationId}`);
  expect(response.status).toBe(200);
  return ConvexInstallationStatusSchema.parse(await response.json());
}
async function changeConfig() {
  await local.d1
    .prepare("UPDATE environments SET config_version = config_version + 1 WHERE id = 'env'")
    .run();
}
function dispatch(webhookKek: string, at: Date, fetcher: typeof fetch) {
  return dispatchConvexWebhooks({
    repo,
    scope: envScope("app", "env"),
    webhookKek,
    webhookKeyVersion: "v1",
    policy: coordinatorDeliveryPolicy(() => at),
    fetcher,
  });
}
const deleted = () => new Response(null, { status: 404, headers: { "convex-usher": "usher" } });
const VERSION_URL = "https://example.convex.cloud/version";

describe("Convex preparation failures probe for deleted deployments", () => {
  it("makes an undecryptable installation dormant when its deployment is deleted", async () => {
    const fetcher = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url) === VERSION_URL) return deleted();
      throw new Error(`Unexpected request to ${String(url)}`);
    });
    expect(await dispatch(REPLACED_KEY, FAILED_AT, fetcher)).toBe(1);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(VERSION_URL, expect.anything());
    expect(await health()).toMatchObject({
      status: "active",
      deploymentMissingAt: FAILED_AT.toISOString(),
      pendingCount: 0,
    });
    expect(await dispatch(REPLACED_KEY, AFTER_RETRY, fetcher)).toBe(0);
    await changeConfig();
    expect(await health()).toMatchObject({ pendingCount: 0 });
  });

  it.each([
    ["live", async () => new Response("1.0", { status: 200 })],
    [
      "inconclusive",
      async () => {
        throw new TypeError("network down");
      },
    ],
  ])("keeps retrying loudly when the deployment probe is %s", async (_state, probe) => {
    expect(await dispatch(REPLACED_KEY, FAILED_AT, probe)).toBe(1);
    expect(consoleError).toHaveBeenCalledWith(
      "convex_webhook_delivery_preparation_failed",
      expect.objectContaining({ code: "DELIVERY_PREPARATION_FAILED" }),
    );
    expect(await health()).toMatchObject({
      status: "active",
      deploymentMissingAt: null,
      pendingCount: 1,
      latestDeliveryError: { kind: "internal", code: "DELIVERY_PREPARATION_FAILED" },
    });
    expect(await dispatch(REPLACED_KEY, AFTER_RETRY, probe)).toBe(1);
  });

  it("ignores a deletion probe that finishes after the installation re-registers", async () => {
    let release!: (response: Response) => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const failing = dispatch(REPLACED_KEY, FAILED_AT, () => {
      started();
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    });
    await ready;
    await register();
    release(deleted());
    await failing;
    expect(await health()).toMatchObject({ deploymentMissingAt: null, pendingCount: 1 });
    const version = await repo.convex.environmentVersion(envScope("app", "env"));
    const delivered = async () => new Response(null, { status: 204 });
    expect(await dispatch(KEY, AFTER_RETRY, delivered)).toBe(1);
    expect(await health()).toMatchObject({ pendingCount: 0, lastDeliveredVersion: version });
  });
});
