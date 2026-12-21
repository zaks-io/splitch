import { createControlPlaneSdk } from "@splitch/control-plane-sdk";
import { createMcpOperationAdapter } from "@splitch/control-plane-sdk/mcp-operation-adapter";
import { appScope } from "@splitch/db";
import { describe, expect, it, vi } from "vitest";
import { createRunAttentionReader, type RunAttentionReader } from "./attention-analysis-reader";
import {
  ATTENTION_TEST_TIMEOUT,
  authFor,
  type EnvironmentAttentionItem,
  harness,
  OTHER_APP_ID,
  QA_ENVIRONMENT_ID,
  readySummary,
  repository,
  setupAttentionRollupFixture,
  USER_ID,
} from "./attention-rollup-fixture";
import { seedOtherOrganization } from "./attention-rollup-seeds";
import { ids, NOW } from "./config-store-fixture-data";

setupAttentionRollupFixture();

describe("attention rollup Organization isolation", { timeout: ATTENTION_TEST_TIMEOUT }, () => {
  it("never surfaces another Organization's Environments or reads its analysis", async () => {
    // A second Organization with its own Organization, App, Environment and running
    // Experiment, seeded with attention so any leak flips a flag rather than
    // matching the caller's own data.
    const other = await seedOtherOrganization(repository());
    const scopes: Array<{ appId: string; environmentId: string }> = [];
    const runAttention: RunAttentionReader = {
      async read(appId, runs) {
        scopes.push(...runs.map((run) => ({ appId, ...run })));
        return runs.map(() => readySummary({ srm: appId === other.appId }));
      },
    };
    const app = harness(runAttention, authFor(ids.appId, USER_ID));

    const own = await app.request(`/apps/${ids.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });
    const body = (await own.json()) as { appId: string; items: EnvironmentAttentionItem[] };

    expect(own.status).toBe(200);
    expect(body.appId).toBe(ids.appId);
    expect(body.items.map((item) => item.environmentId).sort()).toEqual(
      [ids.devEnvironmentId, ids.environmentId, QA_ENVIRONMENT_ID].sort(),
    );
    expect(body.items.every((item) => item.state !== "attention")).toBe(true);
    // Non-vacuous: reads did happen, and every one stayed inside the caller's App.
    expect(scopes).toHaveLength(2);
    expect(scopes.every((scope) => scope.appId === ids.appId)).toBe(true);
    expect(scopes.some((scope) => scope.environmentId === other.environmentId)).toBe(false);

    // The same live credential must not reach the other Organization's App by asking.
    const crossOrganization = await app.request(`/apps/${other.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });

    expect(crossOrganization.status).toBe(403);
    expect(scopes.some((scope) => scope.appId === other.appId)).toBe(false);
  });

  it("fails loud when the analysis boundary is unavailable", async () => {
    const app = harness(
      createRunAttentionReader({ fetch: async () => new Response(null, { status: 503 }) }),
      authFor(ids.appId, USER_ID),
    );

    const response = await app.request(`/apps/${ids.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      details: { retryAfterMs: 30_000 },
    });
  });

  it("rejects an unknown include value before reading Run summaries", async () => {
    const read = vi.fn<RunAttentionReader["read"]>();
    const app = harness({ read }, authFor(ids.appId, USER_ID));
    const response = await app.request(`/apps/${ids.appId}/attention-rollup?include=unknown`, {
      headers: { authorization: "Bearer valid" },
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(read).not.toHaveBeenCalled();
  });

  // Layer consistency with Analysis Worker results.ts: a Run-provenance mismatch
  // is permanent. Emitting SERVICE_UNAVAILABLE would invite polling through a
  // fault that waiting never clears (ADR-0036).
  it("refuses a Run-provenance mismatch as non-retryable INTERNAL_SERVER_ERROR", async () => {
    const app = harness(
      createRunAttentionReader({
        fetch: async (request) => {
          const { runs } = (await request.json()) as { runs: Array<{ runId: string }> };
          return Response.json({
            appId: ids.appId,
            items: runs.map((run) => ({
              run: { ...run, runId: "run_some_other_run" },
              reading: readySummary(),
            })),
          });
        },
      }),
      authFor(ids.appId, USER_ID),
    );

    const response = await app.request(`/apps/${ids.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });
    const body = (await response.json()) as { code: string; details: unknown };

    expect(response.status).toBe(500);
    expect(body.code).toBe("INTERNAL_SERVER_ERROR");
    expect(body.details).not.toHaveProperty("retryAfterMs");
    expect(response.headers.get("retry-after")).toBeNull();
  });

  it("rejects cross-App scope and stale membership before analysis reads", async () => {
    const read = vi.fn<RunAttentionReader["read"]>();
    const reader = { read };
    const crossApp = harness(reader, authFor(OTHER_APP_ID, USER_ID));
    const staleMembership = harness(reader, authFor(ids.appId, "user_not_a_member"));

    const crossResponse = await crossApp.request(`/apps/${ids.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });
    const staleResponse = await staleMembership.request(`/apps/${ids.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });

    expect(crossResponse.status).toBe(403);
    expect(staleResponse.status).toBe(403);
    expect(read).not.toHaveBeenCalled();
  });

  it("rejects stale Organization membership before analysis reads", async () => {
    const repo = repository();
    await repo.identity.createAppMembership(appScope(ids.appId), {
      userId: "user_not_in_org",
      role: "member",
      createdAt: NOW,
    });
    const read = vi.fn<RunAttentionReader["read"]>();
    const app = harness({ read }, authFor(ids.appId, "user_not_in_org"));

    const response = await app.request(`/apps/${ids.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });

    expect(response.status).toBe(403);
    expect(read).not.toHaveBeenCalled();
  });

  // The mirror of the case above: Organization membership alone must not carry a
  // caller into an App they were never added to.
  it("rejects an Organization member with no App membership before analysis reads", async () => {
    const repo = repository();
    await repo.identity.createOrgMembership({
      orgId: ids.orgId,
      userId: "user_org_only",
      role: "member",
      createdAt: NOW,
    });
    const read = vi.fn<RunAttentionReader["read"]>();
    const app = harness({ read }, authFor(ids.appId, "user_org_only"));

    const response = await app.request(`/apps/${ids.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });

    expect(response.status).toBe(403);
    expect(read).not.toHaveBeenCalled();
  });
});

it.each(["missing", "stale"] as const)(
  "isolates a %s Run summary from another Environment",
  async (reason) => {
    const app = harness(
      createRunAttentionReader({
        fetch: async (request) => {
          const { runs } = (await request.json()) as { runs: Array<{ runId: string }> };
          return Response.json({
            appId: ids.appId,
            items: runs.map((run, index) => ({
              run,
              reading:
                index === 0
                  ? { state: "unavailable", reason, retryable: true }
                  : readySummary({ srm: true }),
            })),
          });
        },
      }),
      authFor(ids.appId, USER_ID),
    );
    const path = `/apps/${ids.appId}/attention-rollup`;
    const legacy = await app.request(path, { headers: { authorization: "Bearer valid" } });
    expect(legacy.status).toBe(503);
    expect(legacy.headers.get("retry-after")).toBe("30");
    await expect(legacy.json()).resolves.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      outcome: "retryable",
    });

    const options = {
      baseUrl: "https://control-plane.test",
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        app.request(new Request(input, init)),
    };
    const input = { appId: ids.appId };
    const typed = await createControlPlaneSdk(options).apps.getAttentionRollup(input);
    const dynamic = await createMcpOperationAdapter(options).callOperationById(
      "app_attention_rollup_get",
      input,
    );
    expect(dynamic).toEqual(typed);
    expect(typed).toMatchObject({
      ok: true,
      status: 200,
      data: {
        items: expect.arrayContaining([
          {
            environmentId: ids.devEnvironmentId,
            state: "unavailable",
            srm: false,
            guardrail: false,
            unavailableRuns: [
              {
                experimentId: "exp_attention_dev",
                runId: "run_attention_dev",
                reason,
                retryable: true,
              },
            ],
          },
          { environmentId: ids.environmentId, state: "attention", srm: true, guardrail: false },
        ]),
      },
    });
  },
  ATTENTION_TEST_TIMEOUT,
);
