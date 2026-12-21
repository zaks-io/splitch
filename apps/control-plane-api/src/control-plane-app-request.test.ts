import { env } from "cloudflare:workers";
import { inspect } from "node:util";
import { createRepository } from "@splitch/db";
import type { Principal } from "@splitch/worker-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleControlPlaneAppRequest } from "./control-plane-app-request";
import type { ControlPlaneApiEnv } from "./env";
import { resetOrganizationGraph, seedAppMember, seedOrgApp, seedOrgMember } from "./test-seeds";

const auditForward = vi.hoisted(() => {
  // Pool setup imports the Worker entrypoint before this mock is installed.
  vi.resetModules();
  return vi.fn(async (_input: unknown) => 0);
});
vi.mock("./audit-events", () => ({ forwardAuditEvents: auditForward }));

const USER = "user_dispatch";
const APP_A = "app_dispatch_a";
let repo: ReturnType<typeof createRepository>;

beforeEach(async () => {
  auditForward.mockReset().mockResolvedValue(0);
  await env.DB.batch(
    [
      "config_webhook_deliveries",
      "cloudflare_config_deliveries",
      "convex_installations",
      "cloudflare_installations",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
  await resetOrganizationGraph(env.DB);
  await seedReachableApp(APP_A, "neuron");
  repo = createRepository(env.DB);
});
afterEach(() => vi.restoreAllMocks());

it("reports a background audit failure without leaking the fault", async () => {
  const code = "audit_event_forward_failed";
  const canary = "mutationdispatchprivatecanary";
  auditForward.mockRejectedValueOnce(new Error(canary, { cause: new Error(canary) }));
  const logs = vi.spyOn(console, "error").mockImplementation(() => {});
  const { response, background } = await request("/apps/neuron", "PATCH", { name: "Renamed" });
  expect(response.status).toBe(200);
  const failures = background.filter((result) => result.status === "rejected");
  expect(failures).toHaveLength(1);
  const failure = failures[0].reason;
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toBe(code);
  expect(Object.getOwnPropertyNames(failure)).toEqual(["stack", "message"]);
  expect(logs).toHaveBeenCalledWith(
    expect.objectContaining({ message: code, job: "audit-event-forward", trigger: "mutation" }),
  );
  expect(inspect([background, logs.mock.calls], { showHidden: true, depth: null })).not.toContain(
    canary,
  );
});

it("forwards audit events using the canonical App ID resolved from a slug", async () => {
  const { response } = await request("/apps/neuron", "PATCH", { name: "Renamed" });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ id: APP_A, name: "Renamed" });
  expect(auditForward).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ scope: { appId: APP_A } }),
  );
});

async function request(
  path: string,
  method: string,
  body?: unknown,
  actor = principal(APP_A, [APP_A]),
) {
  const pending: Promise<unknown>[] = [];
  const waitUntil = vi.fn((promise: Promise<unknown>) => {
    pending.push(promise);
  });
  const ctx = { waitUntil, passThroughOnException: vi.fn() } as unknown as ExecutionContext;
  const runtime = {
    ...env,
    SPLITCH_PLATFORM_TARGET: "local",
  } as ControlPlaneApiEnv;
  const response = await handleControlPlaneAppRequest({
    request: new Request(`https://control-plane.test${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env: runtime,
    ctx,
    repo,
    authResolver: async () => ({ ok: true, principal: actor }),
    door: "binding",
    delegated: true,
  });
  const background = await Promise.allSettled(pending);
  return { response, background };
}

function principal(appId: string | null, appIds: string[]): Principal {
  return {
    kind: "control-plane-token",
    id: USER,
    scopes: appIds.map((id) => `app:${id}:owner`),
    orgId: null,
    appId,
    environmentId: null,
    authDoor: "device_flow",
  };
}

async function seedReachableApp(appId: string, appKey: string) {
  const orgId = `org_${appId}`;
  await seedOrgApp(env.DB, {
    orgId,
    orgName: appId,
    orgSlug: appId,
    appId,
    appName: appKey,
    appKey,
  });
  await seedOrgMember(env.DB, { orgId, userId: USER, role: "owner" });
  await seedAppMember(env.DB, { appId, userId: USER, role: "owner" });
}
