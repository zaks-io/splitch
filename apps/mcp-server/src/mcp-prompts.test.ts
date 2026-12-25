import {
  CreateExperimentRequestSchema,
  type RecommendedAction,
  recommendedActions,
  StartRunRequestSchema,
} from "@splitch/contracts";
import { describe, expect, it } from "vitest";
import { JSON_RPC_INVALID_PARAMS } from "./json-rpc";
import { handleMcpServerRequest } from "./mcp-handler";
import { MCP_PROMPT_NAMES, RECOVERY_OPERATION_IDS } from "./mcp-prompt-types";
import {
  allPromptPlans,
  assertAllPromptOperationIds,
  assertPromptOperationIds,
  getMcpPrompt,
  getPromptPlan,
  listMcpPrompts,
  s08DerivedToolNames,
} from "./mcp-prompts";
import type {
  McpSessionContext,
  McpSessionStore,
  McpSessionTransport,
} from "./mcp-session-context";
import { McpSessionNotFoundError } from "./mcp-session-store";
import {
  allowMcpRevocations,
  staticMcpTokenVerifier,
  TEST_MCP_DELEGATION_SECRET,
} from "./mcp-test-verifier";

const service = "splitch-mcp-server";
const defaultAuthorization = "Bearer local-test-token";

describe("MCP prompts workflows", () => {
  it("lists the six plan-template prompts", async () => {
    const response = await mcp("prompts/list");
    const body = (await response.json()) as JsonRpcSuccess<{
      prompts: Array<{ name: string }>;
    }>;

    expect(response.status).toBe(200);
    expect(body.result.prompts.map((prompt) => prompt.name)).toEqual([...MCP_PROMPT_NAMES]);
    expect(listMcpPrompts().prompts).toHaveLength(6);
  });

  it("advertises prompts capability on initialize", async () => {
    const response = await mcp("initialize");
    const body = (await response.json()) as JsonRpcSuccess<{
      capabilities: { prompts?: { listChanged: boolean } };
    }>;

    expect(body.result.capabilities.prompts).toEqual({ listChanged: false });
  });

  it("every operationId in every prompt exists in the S08-derived tool set", () => {
    const known = s08DerivedToolNames();
    expect(known.has("context_use")).toBe(true);
    expect(known.has("flags_test_eval")).toBe(true);
    expect(known.has("apps_create")).toBe(true);

    expect(() => assertAllPromptOperationIds(known)).not.toThrow();

    for (const plan of allPromptPlans()) {
      expect(plan.operationIds.length).toBeGreaterThanOrEqual(0);
      for (const operationId of plan.operationIds) {
        expect(known.has(operationId), `${operationId} missing from S08 tools`).toBe(true);
      }
      // Messages name tools with Call `operationId`: and must match the plan order.
      const named = plan.messages
        .map((entry) => /^Call `([a-z][a-z0-9_]*)`:/.exec(entry.content.text)?.[1])
        .filter((id): id is string => id !== undefined);
      expect(named).toEqual([...plan.operationIds]);
    }
  });

  it("fails loudly when a prompt references a nonexistent operationId", () => {
    const known = s08DerivedToolNames();
    expect(() => assertPromptOperationIds(["flags_list", "does_not_exist_tool"], known)).toThrow(
      /does_not_exist_tool/,
    );
    expect(() => assertPromptOperationIds(["flags_list"], known)).not.toThrow();
  });

  it("each prompt returns a message sequence with no mutation", async () => {
    const sessionStore = trackingSessionStore();
    const sessionId = await initializeSession(sessionStore);
    const writesBefore = sessionStore.writes;

    const cases: Array<{ name: string; arguments: Record<string, unknown> }> = [
      { name: "onboard_new_app", arguments: { orgId: "org_demo", appName: "Demo App" } },
      { name: "ship_a_flag", arguments: { flagKey: "checkout", variants: "on,off" } },
      {
        name: "run_an_experiment",
        arguments: {
          flagId: "flag_checkout",
          variants: "a,b",
          allocation: "50,50",
        },
      },
      { name: "end_a_run", arguments: { runId: "run_1", experimentId: "exp_1" } },
      {
        name: "recover_from_error",
        arguments: {
          errorCode: "EXPERIMENT_RUNNING",
          details: { recommendedAction: "END_RUNNING_RUN_FIRST", runningRunId: "run_live" },
        },
      },
      { name: "diagnose_setup", arguments: { flagKey: "checkout" } },
    ];

    for (const prompt of cases) {
      const response = await mcp("prompts/get", prompt, { sessionId, sessionStore });
      const body = (await response.json()) as JsonRpcSuccess<{
        description: string;
        messages: Array<{ role: string; content: { type: string; text: string } }>;
      }>;

      expect(response.status).toBe(200);
      expect(body.result.messages.length).toBeGreaterThan(0);
      expect(body.result.messages.every((entry) => entry.content.type === "text")).toBe(true);
      expect(sessionStore.writes).toBe(writesBefore);
    }

    // Direct getPrompt path also performs no writes.
    const directWrites = sessionStore.writes;
    getMcpPrompt("onboard_new_app", { orgId: "org_demo", appName: "Demo App" });
    expect(sessionStore.writes).toBe(directWrites);
  });

  it("recover_from_error returns the documented step sequence for each recommendedAction", () => {
    for (const action of recommendedActions) {
      const plan = getPromptPlan("recover_from_error", {
        errorCode: "EXPERIMENT_RUNNING",
        details: {
          recommendedAction: action,
          runningRunId: "run_live",
          retryAfterMs: 250,
          approvalRequestId: "apr_01J00000000000000000000000",
        },
        ...(action === "CREATE_NEW_RUN" ? { flagId: "flag_checkout" } : {}),
      });
      expect(plan.operationIds).toEqual([...RECOVERY_OPERATION_IDS[action as RecommendedAction]]);
    }

    const selectorPlan = getPromptPlan("recover_from_error", {
      errorCode: "SELECTOR_AMBIGUOUS",
      details: { recommendedAction: "USE_CANONICAL_ID", candidates: [] },
    });
    expect(selectorPlan.messages.at(-1)?.content.text).toContain("by=id");

    expect(() =>
      getPromptPlan("recover_from_error", {
        errorCode: "RUN_FROZEN",
        details: { recommendedAction: "CREATE_NEW_RUN", currentRunId: "run_1" },
      }),
    ).toThrow(/requires prompt argument "flagId"/);

    const stringDetailsPlan = getPromptPlan("recover_from_error", {
      errorCode: "RATE_LIMITED",
      details: JSON.stringify({ recommendedAction: "RETRY_AFTER", retryAfterMs: 500 }),
    });
    expect(stringDetailsPlan.operationIds).toEqual([]);
    expect(stringDetailsPlan.messages.some((entry) => entry.content.text.includes("500"))).toBe(
      true,
    );
  });

  it("reports a bad prompt argument as invalid params, not an internal fault", async () => {
    // A missing required prompt argument (json-rpc.ts's -32603 contract: "the
    // arguments are not the problem, so changing them will not help") is the
    // opposite of what happened here, so PromptArgumentError must map to
    // -32602 (invalid params) rather than -32603.
    const response = await mcp("prompts/get", { name: "recover_from_error", arguments: {} });
    const body = (await response.json()) as JsonRpcError;

    expect(body.error.code).toBe(JSON_RPC_INVALID_PARAMS);
    expect(body.error.message).toBe("Invalid params");
  });
});

describe("run_an_experiment", () => {
  it("returns a typed draft and a Policy-aware Start through prompts/get", async () => {
    const response = await mcp("prompts/get", {
      name: "run_an_experiment",
      arguments: { flagId: "flag_checkout", variants: "control,treatment", allocation: "50,50" },
    });
    const { result } = (await response.json()) as JsonRpcSuccess<ReturnType<typeof getMcpPrompt>>;
    const steps = result.messages.map((entry) => entry.content.text);
    const step = (operation: string) => {
      const text = steps.find((line) => line.startsWith(`Call \`${operation}\``));
      if (!text) throw new Error(`Missing ${operation} step`);
      return text;
    };
    expect(step("flags_get")).toContain("Variants");
    expect(step("flags_get")).toMatch(/Stop before writing if the Flag is disabled.*cannot verify/);
    const example = (text: string) => JSON.parse(text.split("\nExample arguments: ")[1] ?? "");
    const draft = CreateExperimentRequestSchema.parse(example(step("experiments_create")));
    expect(draft).toMatchObject({
      flagId: "flag_checkout",
      metrics: [],
      allocation: { control: 50, treatment: 50 },
    });

    const start = step("experiments_start");
    expect(start).toContain('Only under "confirm" and with explicit authorization');
    const action = /review: \{ action: "([^"]+)" \}/.exec(start)?.[1];
    expect(action).toBe("approve_and_apply");
    expect(start).toContain("APPROVAL_REVIEW_REQUIRED");
    const { appId, environmentId, experimentId, ...body } = example(start);
    expect({ appId, environmentId }).toEqual({
      appId: draft.appId,
      environmentId: draft.environmentId,
    });
    expect(experimentId).toBeTruthy();
    expect(StartRunRequestSchema.parse(body)).not.toHaveProperty("review");
    StartRunRequestSchema.parse({ ...body, review: { action } });
    expect(step("flags_test_eval")).toContain("liveRunId");
  });
});

async function initializeSession(sessionStore: McpSessionStore): Promise<string> {
  const response = await mcp("initialize", undefined, { sessionStore });
  const sessionId = response.headers.get("mcp-session-id");
  expect(sessionId).toBeTruthy();
  return sessionId as string;
}

async function mcp(
  method: string,
  params?: unknown,
  options: {
    authorization?: string;
    sessionId?: string;
    sessionStore?: McpSessionStore;
  } = {},
): Promise<Response> {
  return handleMcpServerRequest({
    request: new Request("https://mcp.test/mcp", {
      method: "POST",
      headers: {
        authorization: options.authorization ?? defaultAuthorization,
        "content-type": "application/json",
        ...(options.sessionId ? { "mcp-session-id": options.sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    service,
    platformTarget: "local",
    tokenVerifier: staticMcpTokenVerifier({
      subject: "user_local_test",
      scopes: ["app:app_local:admin"],
      authDoor: "id_jag",
    }),
    revocations: allowMcpRevocations(),
    controlPlaneDelegationSecret: TEST_MCP_DELEGATION_SECRET,
    controlPlaneFetch: async () => {
      throw new Error("prompts must not call the control plane");
    },
    sessionStore: options.sessionStore ?? trackingSessionStore(),
  });
}

function trackingSessionStore(): McpSessionStore & { writes: number } {
  const sessions = new Map<
    string,
    { subject: string; context?: McpSessionContext; transport?: McpSessionTransport }
  >();
  return {
    writes: 0,
    async create(subject, transport) {
      this.writes += 1;
      const id = crypto.randomUUID();
      sessions.set(id, { subject, transport });
      return id;
    },
    async get(id, subject) {
      return ownedSession(sessions, id, subject).context;
    },
    async getTransport(id, subject) {
      return ownedSession(sessions, id, subject).transport;
    },
    async set(id, context, subject) {
      this.writes += 1;
      const record = ownedSession(sessions, id, subject);
      sessions.set(id, { ...record, context });
    },
    async end(id, subject) {
      this.writes += 1;
      ownedSession(sessions, id, subject);
      sessions.delete(id);
    },
  };
}

function ownedSession(
  sessions: Map<
    string,
    { subject: string; context?: McpSessionContext; transport?: McpSessionTransport }
  >,
  id: string,
  subject: string,
): { subject: string; context?: McpSessionContext; transport?: McpSessionTransport } {
  const session = sessions.get(id);
  if (!session || session.subject !== subject) throw new McpSessionNotFoundError();
  return session;
}

interface JsonRpcSuccess<T> {
  result: T;
}

interface JsonRpcError {
  error: { code: number; message: string };
}
