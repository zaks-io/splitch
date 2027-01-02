import { env } from "cloudflare:workers";
import type { PersonalAccessTokenGrant } from "@splitch/contracts";
import { createRepository } from "@splitch/db";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runAppDeletionCompletion } from "../src/app-deletion-completion-scheduled";
import { makeControlPlaneAuthResolver } from "../src/auth-resolver";
import type { ControlPlaneApiEnv } from "../src/env";
import { makeTokenMembershipAccess } from "../src/token-membership";
import { AUDIENCE, OWNER, TENANT_A } from "./index-mcp-fixtures";
import { call, seedToken, setupPatMcpFixture } from "./personal-access-token-mcp-fixture";

vi.hoisted(() => vi.resetModules());
vi.mock("../src/approval-archive-tinybird", async (original) => ({
  ...(await original<typeof import("../src/approval-archive-tinybird")>()),
  appendAuditLogRows: vi.fn(async () => undefined),
}));

const orgTarget = `org:${TENANT_A.orgId}`;
const WRITE: PersonalAccessTokenGrant = {
  target: orgTarget,
  role: "admin",
  permissions: ["write", "credentials"],
};
const DELETE: PersonalAccessTokenGrant = {
  target: orgTarget,
  role: "owner",
  permissions: ["delete"],
};

let drained = false;
let failingPhase: string | null = null;
const evaluation = {
  fetch: async (request: Request) => {
    const phase = new URL(request.url).searchParams.get("phase");
    if (phase === failingPhase) return new Response("broken", { status: 500 });
    if (drained || phase !== "finalize") return Response.json({ deleted: true });
    return Response.json(
      {
        code: "SERVICE_UNAVAILABLE",
        message: "Holdover write outbox is still draining",
        details: { retryAfterMs: 30_000, mutationCommitted: true },
      },
      { status: 503 },
    );
  },
};
const analysisFetch = vi.fn(async () => Response.json({ deleted: true }));
let exportsAvailable = true;
const privacyExports = {
  list: async () => {
    if (!exportsAvailable) throw new Error("R2 list failed");
    return { objects: [], truncated: false };
  },
};
const bindings = {
  EVALUATION_API: evaluation,
  ANALYSIS_API: { fetch: analysisFetch },
  PRIVACY_EXPORTS: privacyExports,
} as unknown as Pick<ControlPlaneApiEnv, "EVALUATION_API" | "ANALYSIS_API" | "PRIVACY_EXPORTS">;
let workerEnv: ControlPlaneApiEnv;

const identity = () => createRepository(env.DB).identity;
const deleteApp = (appId: string) => call("apps_delete", "DELETE", `/apps/${appId}`);

async function useToken(grants: PersonalAccessTokenGrant[], userId = OWNER) {
  await env.DB.prepare("DELETE FROM personal_access_tokens").run();
  await seedToken(grants, { userId });
}

let sequence = 0;
/** An App whose deletion committed, but whose Entity drain did not finish. */
async function startDeletion(): Promise<string> {
  await useToken([WRITE, DELETE]);
  const key = `unfinished-${++sequence}`;
  const created = await call("apps_create", "POST", `/orgs/${TENANT_A.orgId}/apps`, {
    name: key,
    key,
    idempotency_key: key,
  });
  const appId = ((await created.json()) as { app: { id: string } }).app.id;
  drained = false;
  const response = await deleteApp(appId);
  expect(response.status, await response.clone().text()).toBe(503);
  expect(await response.json()).toMatchObject({ details: { mutationCommitted: true } });
  expect(await identity().getApp(appId)).toBeNull();
  return appId;
}

beforeAll(async () => {
  workerEnv = await setupPatMcpFixture(bindings);
});
beforeEach(async () => {
  await env.DB.prepare("DELETE FROM app_deletion_sagas").run();
  analysisFetch.mockClear();
  failingPhase = null;
  exportsAvailable = true;
});

describe("a Personal Access Token retrying its own App deletion", () => {
  it("finishes the cleanup, and repeats safely afterwards", async () => {
    const appId = await startDeletion();
    drained = true;
    for (const attempt of ["retry", "repeat"]) {
      const response = await deleteApp(appId);
      expect(response.status, `${attempt}: ${await response.clone().text()}`).toBe(200);
    }
    expect(await identity().getAppDeletionSaga(appId)).toMatchObject({ phase: "complete" });
    expect(analysisFetch).toHaveBeenCalledOnce();
  });

  it("asks for another retry when stored privacy exports cannot be deleted", async () => {
    const appId = await startDeletion();
    drained = true;
    exportsAvailable = false;
    const refused = await deleteApp(appId);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      details: { mutationCommitted: true },
    });
    exportsAvailable = true;
    expect((await deleteApp(appId)).status).toBe(200);
  });

  it.each<[string, PersonalAccessTokenGrant[]]>([
    ["no delete permission", [WRITE]],
    ["delete below owner", [{ ...DELETE, role: "admin" }]],
    ["delete on another App only", [{ ...DELETE, target: `app:${TENANT_A.appId}` }]],
  ])("refuses a token with %s", async (_label, grants) => {
    const appId = await startDeletion();
    await useToken(grants);
    drained = true;
    expect((await deleteApp(appId)).status).toBe(403);
    expect(await identity().getAppDeletionSaga(appId)).toMatchObject({ phase: "d1_deleted" });
  });

  it("refuses everyone but the actor who started it", async () => {
    const appId = await startDeletion();
    await env.DB.prepare("UPDATE app_deletion_sagas SET actor_id = 'user_other'").run();
    drained = true;
    expect((await deleteApp(appId)).status).toBe(403);
  });

  it("refuses an actor removed from the Organization", async () => {
    const appId = await startDeletion();
    const move = (from: string, to: string) =>
      env.DB.prepare("UPDATE org_memberships SET user_id = ? WHERE org_id = ? AND user_id = ?")
        .bind(to, TENANT_A.orgId, from)
        .run();
    drained = true;
    await move(OWNER, "user_removed");
    try {
      expect((await deleteApp(appId)).status).toBe(403);
    } finally {
      await move("user_removed", OWNER);
    }
  });

  it("restores no other access to the deleted App", async () => {
    const appId = await startDeletion();
    for (const [operation, method, body] of [
      ["apps_get", "GET", undefined],
      ["apps_update", "PATCH", { name: "Must refuse" }],
    ] as const) {
      expect((await call(operation, method, `/apps/${appId}`, body)).status, operation).toBe(403);
    }
  });
});

describe("a login session retrying its own App deletion", () => {
  const authorize = (appId: string, method: string, sub = OWNER) =>
    makeControlPlaneAuthResolver({
      verifier: {
        verify: async () => ({
          sub,
          scopes: [`app:${appId}:owner`],
          authDoor: "device_flow" as const,
        }),
      },
      sessions: { isRevoked: async () => false },
      membershipAccess: makeTokenMembershipAccess(createRepository(env.DB)),
    })(
      new Request(`${AUDIENCE}/apps/${appId}`, {
        method,
        headers: { authorization: "Bearer jwt" },
      }),
    );

  it("is accepted for that deletion alone", async () => {
    const appId = await startDeletion();
    expect(await authorize(appId, "DELETE")).toMatchObject({ ok: true, principal: { appId } });
    expect(await authorize(appId, "GET")).toMatchObject({ ok: false });
    expect(await authorize(appId, "DELETE", "user_other")).toMatchObject({ ok: false });
  });
});

describe("the unfinished App deletion sweep", () => {
  const sweep = (ageMs: number) =>
    runAppDeletionCompletion(
      workerEnv,
      { cron: "* * * * *", scheduledTime: Date.now() + ageMs } as ScheduledController,
      { waitUntil() {} },
    );

  it("finishes a quiet deletion without anyone retrying", async () => {
    const appId = await startDeletion();
    drained = true;
    await sweep(0);
    expect(await identity().getAppDeletionSaga(appId)).toMatchObject({ phase: "d1_deleted" });
    await sweep(2 * 60_000);
    expect(await identity().getAppDeletionSaga(appId)).toMatchObject({ phase: "complete" });
    expect(analysisFetch).toHaveBeenCalledOnce();
  });

  it("waits quietly for a long drain, then reports one that never ends", async () => {
    const appId = await startDeletion();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await sweep(2 * 60_000);
    expect(error).not.toHaveBeenCalled();
    await expect(sweep(2 * 60 * 60_000)).rejects.toThrow("app_deletion_completion_failed");
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ message: "app_deletion_completion_failed", appId }),
    );
    expect(await identity().getAppDeletionSaga(appId)).toMatchObject({ phase: "d1_deleted" });
    error.mockRestore();
  });

  it.each(["mark-d1-deleted", "finalize"])("reports a failed %s at once", async (phase) => {
    const appId = await startDeletion();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    failingPhase = phase;
    await expect(sweep(2 * 60_000)).rejects.toThrow("app_deletion_completion_failed");
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ message: "app_deletion_completion_failed", appId }),
    );
    error.mockRestore();
  });
});
