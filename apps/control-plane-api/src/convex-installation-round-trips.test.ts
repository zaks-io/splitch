import { ConvexInstallationSchema } from "@splitch/contracts";
import { createRepository, envScope } from "@splitch/db";
import { createLocalD1, type LocalD1 } from "@splitch/db/test-d1-pool";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { signIntegrationPayload } from "./integration-secret";
import { allowLimiter } from "./test-constants";
import { seedEnvironment, seedOrgApp } from "./test-seeds";

const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const NOW = new Date("2026-12-11T00:00:00.000Z");
const BODY = {
  installationId: "00000000-0000-4000-8000-000000000042",
  callbackUrl: "https://example.convex.site/configuration",
  webhookSecret: "s".repeat(43),
  callbackVerification: "hmac-sha256" as const,
};
const PATH = "/api/integrations/convex/installations";

interface CountedD1 {
  d1: D1Database;
  reset(): void;
  totalRoundTrips(): number;
}

function instrumentD1RoundTrips(d1: D1Database): CountedD1 {
  let roundTrips = 0;
  const proxy = new Proxy(d1, {
    get(target, prop, receiver) {
      if (prop === "batch") {
        return (...args: Parameters<D1Database["batch"]>) => {
          roundTrips += 1;
          return target.batch(...args);
        };
      }
      if (prop === "prepare") {
        return (query: string) => {
          const stmt = target.prepare(query);
          return wrapStatement(stmt);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  function wrapStatement(stmt: D1PreparedStatement): D1PreparedStatement {
    return new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === "bind") {
          return (...values: unknown[]) => wrapStatement(target.bind(...values));
        }
        if (prop === "first" || prop === "all" || prop === "raw" || prop === "run") {
          return (...args: unknown[]) => {
            roundTrips += 1;
            return (target[prop] as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  return {
    d1: proxy,
    reset() {
      roundTrips = 0;
    },
    totalRoundTrips() {
      return roundTrips;
    },
  };
}

let local: LocalD1;
let counted: CountedD1;
let repo: ReturnType<typeof createRepository>;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  local = await createLocalD1();
  await seedOrgApp(local.d1, {
    orgId: "org",
    orgName: "Org",
    appId: "app",
    appName: "App",
    appKey: "app",
  });
  await seedEnvironment(local.d1, { appId: "app", environmentId: "env", key: "prod" });
  await local.d1
    .prepare("UPDATE environments SET config_version = 7 WHERE app_id = 'app' AND id = 'env'")
    .run();
  counted = instrumentD1RoundTrips(local.d1);
  repo = createRepository(counted.d1);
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
      now: () => NOW,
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
});

afterEach(async () => local.dispose());

describe("POST /api/integrations/convex/installations D1 round-trip budget", () => {
  it("completes a fresh install in 3 total D1 round trips (1 expiry guard + 2 handler)", async () => {
    counted.reset();
    const response = await app.request(PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(BODY),
    });

    expect(response.status).toBe(200);
    expect(ConvexInstallationSchema.parse(await response.json())).toEqual({
      installationId: BODY.installationId,
      appId: "app",
      environmentId: "env",
      environmentVersion: 7,
      status: "active",
    });
    expect(counted.totalRoundTrips()).toBe(3);

    const stored = await repo.convex.getInstallation(envScope("app", "env"), BODY.installationId);
    expect(stored?.deploymentCheckedAt).toBe(NOW.toISOString());
  });

  it("completes an idempotent repeat on an active install in 3 total D1 round trips", async () => {
    await app.request(PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(BODY),
    });

    counted.reset();
    const response = await app.request(PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(BODY),
    });

    expect(response.status).toBe(200);
    expect(ConvexInstallationSchema.parse(await response.json())).toEqual({
      installationId: BODY.installationId,
      appId: "app",
      environmentId: "env",
      environmentVersion: 7,
      status: "active",
    });
    expect(counted.totalRoundTrips()).toBe(3);
  });

  it("runs deployment check when createInstallation loses an INSERT OR IGNORE race", async () => {
    await app.request(PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(BODY),
    });

    const recordCheck = vi.spyOn(repo.convex, "recordDeploymentCheck");
    vi.spyOn(repo.convex, "getInstallation").mockResolvedValueOnce(null);

    const response = await app.request(PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(BODY),
    });

    expect(response.status).toBe(200);
    expect(recordCheck).toHaveBeenCalledOnce();
  });
});
