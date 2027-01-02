import { env } from "cloudflare:workers";
import type { PersonalAccessTokenGrant } from "@splitch/contracts";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControlPlaneApiEnv } from "../src/env";
import { TENANT_A } from "./index-mcp-fixtures";
import { call, seedToken, setupPatMcpFixture } from "./personal-access-token-mcp-fixture";

vi.hoisted(() => vi.resetModules());
vi.mock("../src/approval-archive-tinybird", async (original) => ({
  ...(await original<typeof import("../src/approval-archive-tinybird")>()),
  appendAuditLogRows: vi.fn(async () => undefined),
}));

const target = `org:${TENANT_A.orgId}`;
const organization = `/orgs/${TENANT_A.orgId}`;
const ADMIN_WRITE: PersonalAccessTokenGrant = {
  target,
  role: "admin",
  permissions: ["write", "credentials"],
};

// App deletion clears Evaluation and Analysis state over these bindings; acknowledge every phase.
const cleanup = {
  fetch: async () => Response.json({ deleted: true }),
} as unknown as ControlPlaneApiEnv["EVALUATION_API"] & ControlPlaneApiEnv["ANALYSIS_API"];

beforeAll(() => setupPatMcpFixture({ EVALUATION_API: cleanup, ANALYSIS_API: cleanup }));
beforeEach(async () => {
  await env.DB.prepare("DELETE FROM personal_access_tokens").run();
});

async function createApp(key: string): Promise<string> {
  const response = await call("apps_create", "POST", `${organization}/apps`, {
    name: key,
    key,
    idempotency_key: key,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { app: { id: string } }).app.id;
}

describe("one token holding write at admin and delete at owner", () => {
  beforeEach(() => seedToken([ADMIN_WRITE, { target, role: "owner", permissions: ["delete"] }]));

  it("deletes an App it created", async () => {
    const appId = await createApp("pat-owner-delete");
    const deleted = await call("apps_delete", "DELETE", `/apps/${appId}`);
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    const row = await env.DB.prepare("SELECT id FROM apps WHERE id = ?").bind(appId).first();
    expect(row).toBeNull();
  });

  it("cannot change the Organization or its members", async () => {
    for (const [operation, method, path, body] of [
      ["organizations_update", "PATCH", organization, { name: "Must refuse" }],
      [
        "organization_members_add",
        "POST",
        `${organization}/members`,
        { userId: "user_x", role: "member" },
      ],
    ] as const) {
      const response = await call(operation, method, path, body);
      expect(response.status, operation).toBe(403);
      expect(await response.json()).toMatchObject({
        code: "FORBIDDEN",
        message: expect.stringContaining("members"),
      });
    }
  });

  it("is authorized for Organization deletion, which has no implementation to run", async () => {
    const response = await call("organizations_delete", "DELETE", organization);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    const row = await env.DB.prepare("SELECT id FROM organizations WHERE id = ?")
      .bind(TENANT_A.orgId)
      .first();
    expect(row).not.toBeNull();
  });
});

it("refuses App deletion to a token holding delete at admin", async () => {
  await seedToken([{ target, role: "admin", permissions: ["write", "credentials", "delete"] }]);
  const appId = await createApp("pat-admin-delete");
  const response = await call("apps_delete", "DELETE", `/apps/${appId}`);
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ code: "INSUFFICIENT_SCOPES" });
});
