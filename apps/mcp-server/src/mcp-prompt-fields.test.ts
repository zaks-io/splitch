import { deriveMcpTools } from "@splitch/contracts";
import { describe, expect, it } from "vitest";
import { type McpPromptMessage, operationIdFromMessage, toolMessage } from "./mcp-prompt-types";
import { allPromptPlans, getPromptPlan } from "./mcp-prompts";
import { mcpToolDefinitions } from "./tool-registry";

interface InputSchema {
  properties?: Record<string, InputSchema>;
  required?: string[];
}

const inputs = new Map(
  mcpToolDefinitions().map((tool) => [tool.name, tool.inputSchema as InputSchema]),
);

// Tool steps mark standalone input names in backticks. Also check assignments and
// inline objects directly, including the original variants= and confirm: mistakes.
function checkFields(detail: string, schema: InputSchema, path: string): void {
  const field = (name: string) => {
    let current = schema;
    for (const part of name.split(".")) {
      const child = current.properties?.[part];
      if (!child || !Object.hasOwn(current.properties ?? {}, part)) {
        throw new Error(`Unknown prompt input ${path}.${name}`);
      }
      current = child;
    }
    return current;
  };
  // Only explicit assignments and type hints identify fields in unmarked prose.
  const flat = detail
    .replace(/\b[Ss]et "?([a-z][\w.]*)"? to\b/g, "$1=")
    .replace(
      /"([a-z][\w.]*)" as (?:an? )?(?:list|array|object|map|string|number|boolean)\b/g,
      "$1=",
    )
    .replace(/"([a-z][\w.]*)"\s*:/g, "$1:")
    .replace(/\b([a-z][\w.]*)\s*[:=]\s*\{([^{}]*)\}/g, (_, name, children) => {
      checkFields(children, field(name), `${path}.${name}`);
      return "";
    });
  for (const match of flat.matchAll(/`([a-z][\w.]*)`|\b([a-z][\w.]*)\s*[:=]/g)) {
    const name = match[1] ?? match[2];
    if (name) field(name);
  }
}

function checkMessage(entry: McpPromptMessage): void {
  const operation = operationIdFromMessage(entry);
  if (!operation) return;
  const schema = inputs.get(operation);
  if (!schema) throw new Error(`Unknown prompt tool ${operation}`);
  const [detail = "", example] = entry.content.text.split("\nExample arguments: ");
  checkFields(detail.slice(`Call \`${operation}\`: `.length), schema, operation);
  if (example === undefined) return;

  const args: Record<string, unknown> = JSON.parse(example);
  for (const name of Object.keys(args)) {
    expect(Object.hasOwn(schema.properties ?? {}, name), `${operation}.${name}`).toBe(true);
  }
  const tool = deriveMcpTools().find((candidate) => candidate.name === operation);
  if (!tool) throw new Error(`Missing input parser for ${operation}`);
  // Zod can strip unknown keys and fill defaults. Check what the client
  // actually sees, including required fields advertised by tools/list.
  expect(Object.keys(args), operation).toEqual(expect.arrayContaining(schema.required ?? []));
  expect(tool.inputSchema.parse(args), operation).toMatchObject(args);
}

describe("MCP prompt tool inputs", () => {
  it("checks rendered calls across every plan and recovery action against tools/list", () => {
    for (const plan of allPromptPlans()) {
      for (const entry of plan.messages) checkMessage(entry);
    }
  });

  // These recoveries retry the original operation without a new Call step.
  it.each([
    ["organization", "organizations_create"],
    ["app", "apps_create"],
    ["environment", "environments_create"],
    ["experiment", "experiments_create"],
  ])("checks the replacement field for %s collisions", (resourceType, operation) => {
    const experiment = resourceType === "experiment";
    const plan = getPromptPlan("recover_from_error", {
      errorCode: experiment ? "EXPERIMENT_KEY_CONFLICT" : "SLUG_CONFLICT",
      details: {
        resourceType,
        recommendedAction: experiment ? "CHOOSE_DIFFERENT_KEY" : "CHOOSE_DIFFERENT_SLUG",
      },
    });
    const field = /different "([^"]+)"/.exec(plan.messages.at(-1)?.content.text ?? "")?.[1];
    if (!field) throw new Error(`Missing replacement field for ${operation}`);
    expect(inputs.get(operation)?.properties, operation).toHaveProperty(field);
  });

  it("checks the selector override on an ambiguous Environment retry", () => {
    const plan = getPromptPlan("recover_from_error", {
      errorCode: "SELECTOR_AMBIGUOUS",
      details: { recommendedAction: "USE_CANONICAL_ID" },
    });
    const retry = plan.messages.at(-1)?.content.text;
    if (!retry) throw new Error("Missing retry guidance");
    checkMessage(toolMessage("environments_get", retry));
  });

  it("rejects unexpected example keys even when the tool parser strips them", () => {
    const call = toolMessage("flags_get", "Get the Flag.", {
      appId: "app_demo",
      flagId: "flag_demo",
      unknownField: true,
    });
    expect(() => checkMessage(call)).toThrow("flags_get.unknownField");
  });

  it("accepts nested inputs without treating Policy values or response fields as inputs", () => {
    checkMessage(
      toolMessage(
        "experiments_start",
        'Set `review.action` to "approve_and_apply" under "confirm".',
      ),
    );
    checkMessage(toolMessage("flags_test_eval", "Require liveRunId to match the Run id."));
    checkMessage(
      toolMessage("experiments_create", 'Set "metrics" as a list. Use "user" as the Entity type.'),
    );
  });

  it.each([
    ["experiments_start", "Send `review.decision`.", "review.decision"],
    ["experiments_start", 'Set review.decision to "approve_and_apply".', "review.decision"],
    ["experiments_create", "Set variants to the Flag catalog.", "variants"],
    ["experiments_create", 'Pass "variants" as a list.', "variants"],
    ["experiments_create", 'Create with variants="a,b".', "variants"],
    ["experiments_start", "Require confirm: true.", "confirm"],
    ["experiments_start", 'Include review: { decision: "approve_and_apply" }.', "review.decision"],
    ["experiments_start", 'Send {"unrecognized":true}.', "unrecognized"],
    ["context_use", "Select the `projectId`.", "projectId"],
  ])("rejects a field absent from %s", (operation, detail, name) => {
    expect(() => checkMessage(toolMessage(operation, detail))).toThrow(`${operation}.${name}`);
  });
});
