import { z } from "zod";
import { ErrorResponseSchema } from "./errors";
import { KILL_SWITCH_OFF_EXEMPTION } from "./kill-switch-off-exemption";
import { composeMcpToolDescription } from "./mcp-tool-description";
import { type ApiRouteContract, jsonMediaTypeSchema } from "./openapi-route";
import { IdempotencyKeySchema } from "./persisted-field-limits";
import {
  CreateMetricRequestSchema,
  CreateMetricRuntimeBodySchema,
} from "./resource-envelopes-account";
import { mcpReversibilityMeta, mcpToolAnnotations } from "./route-effects";
import { routeRegistry } from "./route-registry";
import { personalAccessTokenOperationIds } from "./routes/routes-personal-access-tokens";

/**
 * MCP tool-schema derivation from THE single route registry (ADR-0023/0025). One
 * MCP tool per control-plane route, derived in-memory at MCP server startup — no
 * committed tool-definitions file (a committed artifact would drift from the Zod
 * routes that actually authorize at the Worker; the registry is the only truth).
 *
 * Surface isolation (CRITICAL): MCP exposes the CONTROL PLANE, not the data plane.
 * The discriminator is the route's auth kind. Control-plane routes authenticate
 * with `control-plane-token`; the data-plane SDK endpoints (evaluate/cache telemetry via Client Key,
 * peek via API Key, verify via Client/API Key) and the public discovery doc
 * (openapi_document_get) do NOT, so they derive no tool. An agent verifies via the
 * control-plane `flags_test_eval`, never the data-plane evaluate/peek/verify
 * (mcp-tool-derivation.md "Authorization").
 *
 * A tool schema is pure call shape — input/output/error. It carries NO auth or
 * scope fields: those are guard metadata the Worker enforces and surfaces via the
 * ErrorResponse (UNAUTHORIZED / INSUFFICIENT_SCOPES), never as tool input
 * (mcp-tool-derivation.md "Authorization").
 */

/** The single auth kind that marks a route as an MCP-exposed control-plane tool. */
const MCP_AUTH_KIND = "control-plane-token";

export interface McpToolDefinition {
  /** Tool name = route.operationId (stable, path-independent). */
  name: string;
  description: string;
  /** Flat path, query, and JSON body fields in the Control Plane SDK call shape. */
  inputSchema: z.ZodTypeAny;
  /** The 200 response body schema. */
  outputSchema: z.ZodTypeAny;
  /** Shared ErrorResponse discriminated union — identical for every tool. */
  errorSchema: typeof ErrorResponseSchema;
}

export interface McpProtocolToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  _meta: { reversibilityClass: "reversible" | "compensable" | "irreversible" };
}

/** A route is an MCP tool iff it is a control-plane (token-authed) route. */
export const unavailableControlPlaneOperationIds = [
  "organizations_delete",
  "current_user_privacy_export",
  "current_user_delete",
  "organization_privacy_export",
  "app_privacy_export",
  "entity_privacy_export",
  "entity_privacy_delete",
  "privacy_requests_get",
] as const;

const UNAVAILABLE_CONTROL_PLANE_OPERATIONS = new Set<string>(unavailableControlPlaneOperationIds);
const INTERNAL_CONTROL_PLANE_OPERATIONS = new Set<string>(["principal_capabilities_get"]);
/**
 * Personal Access Token management is a human/CLI act: an MCP credential must
 * never mint, widen, extend, or rotate a PAT, so these routes derive no tool.
 * The Control Plane also never mounts them on its MCP binding door.
 */
const CLI_ONLY_CONTROL_PLANE_OPERATIONS = new Set<string>(personalAccessTokenOperationIds);

export type UnavailableControlPlaneOperationId =
  (typeof unavailableControlPlaneOperationIds)[number];

export function isMcpToolRoute(route: ApiRouteContract): boolean {
  return (
    route.auth === MCP_AUTH_KIND &&
    !UNAVAILABLE_CONTROL_PLANE_OPERATIONS.has(route.operationId) &&
    !INTERNAL_CONTROL_PLANE_OPERATIONS.has(route.operationId) &&
    !CLI_ONLY_CONTROL_PLANE_OPERATIONS.has(route.operationId)
  );
}

/**
 * Pull the request pieces a tool accepts out of the route's openapi config. The
 * config wraps the body under `request.body.content[json].schema`; params/query
 * are Zod object schemas directly on `request`.
 */
function requestParts(route: ApiRouteContract): {
  body?: z.ZodTypeAny;
  params?: z.ZodTypeAny;
  query?: z.ZodTypeAny;
} {
  const request = route.openapi.request ?? {};
  return {
    body: jsonMediaTypeSchema(request.body?.content),
    params: request.params as z.ZodTypeAny | undefined,
    query: request.query as z.ZodTypeAny | undefined,
  };
}

/**
 * Derive the flat tool inputSchema the Control Plane SDK accepts:
 * path params, query params, and JSON body fields all live at the top level.
 * `bodyForRoute` strips path/query fields before forwarding the HTTP body, so the
 * advertised tool schema must include every route field in the same flat shape.
 * A route with no body, path, or query (e.g. organizations_list, keyed entirely
 * off the token) correctly derives an empty-object input — that is a real
 * no-argument tool, not a malformed contract.
 */
function deriveInputSchema(route: ApiRouteContract): z.ZodTypeAny {
  const { body, params, query } = requestParts(route);
  const shape: z.ZodRawShape = {};
  if (params instanceof z.ZodObject) {
    Object.assign(shape, params.shape);
  }
  if (query instanceof z.ZodObject) {
    Object.assign(shape, query.shape);
  }
  const bodyObject = unwrapOptionalObject(body);
  if (bodyObject) {
    Object.assign(shape, bodyObject.shape);
  } else if (body) {
    if (needsFlatShape(route, shape)) {
      throw new Error(
        `mcp-tools: route "${route.operationId}" cannot derive flat input from non-object body plus path/query or idempotency fields`,
      );
    }
    return body;
  }
  return z.object(withFlagReadFields(route, withIdempotencyKeyField(route, shape)));
}

function withFlagReadFields(route: ApiRouteContract, shape: z.ZodRawShape): z.ZodRawShape {
  if (
    route.operationId !== "principal_flags_list" &&
    route.operationId !== "flags_list" &&
    route.operationId !== "flags_get"
  ) {
    return shape;
  }
  return {
    ...shape,
    summary: z
      .boolean()
      .optional()
      .describe("Return the compact Flag definition response instead of hydrated Configurations."),
  };
}

/** A non-object body can only be the whole tool input when the route needs no sibling fields. */
function needsFlatShape(route: ApiRouteContract, shape: z.ZodRawShape): boolean {
  return Object.keys(shape).length > 0 || route.idempotency === "required";
}

/**
 * A `required` route whose contract gives the key no request body — the DELETE
 * mutations — would otherwise derive a strict schema that forbids the one field
 * the MCP adapter reads, leaving the agent an unsatisfiable request with no
 * reachable remedy (ADR-0036, SPL-266).
 */
function withIdempotencyKeyField(route: ApiRouteContract, shape: z.ZodRawShape): z.ZodRawShape {
  if (route.idempotency !== "required" || shape.idempotency_key || shape.idempotencyKey) {
    return shape;
  }
  return { ...shape, idempotency_key: IdempotencyKeySchema };
}

function unwrapOptionalObject(schema: z.ZodTypeAny | undefined): z.ZodObject | undefined {
  // Flat MCP inputs need the complete set of fields across Metric kinds.
  if (schema === CreateMetricRequestSchema) return CreateMetricRuntimeBodySchema;
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault) {
    return unwrapOptionalObject(schema.unwrap() as z.ZodTypeAny);
  }
  return schema instanceof z.ZodObject ? schema : undefined;
}

/** The 200 response schema from the route's openapi config. */
function deriveOutputSchema(route: ApiRouteContract): z.ZodTypeAny {
  const ok = route.openapi.responses[200];
  const schema = ok && "content" in ok ? jsonMediaTypeSchema(ok.content) : undefined;
  if (!schema) {
    throw new Error(`mcp-tools: route "${route.operationId}" has no 200 response schema`);
  }
  return schema;
}

/** Derive one MCP tool from one control-plane route. */
function deriveTool(route: ApiRouteContract): McpToolDefinition {
  const inputSchema = deriveInputSchema(route);
  return {
    name: route.operationId,
    description: composeMcpToolDescription({
      narrative: toolNarrative(route),
      mutates: route.effects.mutates,
      inputSchema,
      bodySchema: requestParts(route).body,
      operationId: route.operationId,
    }),
    inputSchema,
    outputSchema: deriveOutputSchema(route),
    errorSchema: ErrorResponseSchema,
  };
}

/**
 * Authored registry summary plus the few skin-level sentences that are not
 * route.summary (hydrated Flag reads, kill-switch-off). Formats, glossary
 * definitions, and mutation examples are appended from the same Zod input.
 */
function toolNarrative(route: ApiRouteContract): string {
  if (route.operationId === "principal_flags_list") {
    return `${route.summary} Returns complete per-Environment Flag Configurations and running Experiment references for every Environment across those Apps by default.`;
  }
  if (route.operationId === "flags_list" || route.operationId === "flags_get") {
    return `${route.summary} Returns complete per-Environment Flag Configurations and running Experiment references for every Environment in the App by default.`;
  }
  if (route.operationId === "flag_config_update") {
    return `${route.summary} ${KILL_SWITCH_OFF_EXEMPTION}`;
  }
  return route.summary;
}

/**
 * Derive the full MCP tool set from the registry, on demand. One tool per
 * control-plane route; data-plane and discovery routes are excluded by
 * {@link isMcpToolRoute}. Returns in registry order so the tool list is stable.
 */
let tools: readonly McpToolDefinition[] | undefined;
let protocolTools: readonly McpProtocolToolDefinition[] | undefined;

export function deriveMcpTools(): readonly McpToolDefinition[] {
  tools ??= routeRegistry.filter(isMcpToolRoute).map(deriveTool);
  return tools;
}

export function deriveMcpProtocolTools(): readonly McpProtocolToolDefinition[] {
  protocolTools ??= routeRegistry.filter(isMcpToolRoute).map((route) => {
    const tool = deriveTool(route);
    return {
      name: tool.name,
      title: tool.name,
      description: tool.description,
      inputSchema: contextAwareProtocolInputSchema(route, tool.inputSchema),
      outputSchema: z.toJSONSchema(tool.outputSchema) as Record<string, unknown>,
      annotations: mcpToolAnnotations(route.effects),
      _meta: mcpReversibilityMeta(route.effects),
    };
  });
  return protocolTools;
}

/**
 * App and Environment path fields are required by the HTTP route but optional
 * at the MCP protocol boundary because `context_use` can supply them from the
 * transport session before the shared SDK validates the operation input.
 */
function contextAwareProtocolInputSchema(
  route: ApiRouteContract,
  schema: z.ZodTypeAny,
): Record<string, unknown> {
  const input = z.toJSONSchema(schema) as Record<string, unknown>;
  const required = Array.isArray(input.required)
    ? input.required.filter(
        (field) => typeof field !== "string" || !contextScopeFields(route.path).includes(field),
      )
    : undefined;
  if (required === undefined) return input;
  if (required.length === 0) {
    const { required: _required, ...optionalInput } = input;
    return optionalInput;
  }
  return { ...input, required };
}

function contextScopeFields(path: string): readonly string[] {
  return ["appId", "environmentId", "targetEnvironmentId"].filter((field) =>
    path.includes(`:${field}`),
  );
}
