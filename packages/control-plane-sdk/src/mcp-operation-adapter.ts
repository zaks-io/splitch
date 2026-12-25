/**
 * MCP-only operation-id dispatch over the Control Plane API.
 *
 * Normal SDK consumers should use the typed route groups on `createControlPlaneSdk()`
 * (`flags`, `experiments`, …). This adapter exists for dynamic MCP tool execution
 * where the tool name is an `operationId` string resolved at runtime.
 */
import type { ApiRouteContract, ErrorResponse, McpDelegationActor } from "@splitch/contracts";
import {
  createMcpDelegationHeader,
  getRoute,
  jsonMediaTypeSchema,
  MCP_DELEGATION_HEADER,
  userRoles,
} from "@splitch/contracts";
import { z } from "zod";
import { withoutCredentialRedirect } from "./credential-fetch";
import { type ControlPlaneHcOptions, resolveControlPlaneUrl, withAuthorization } from "./hc-client";
import { withIdempotencyHeader } from "./idempotency-header";
import {
  type ControlPlaneOperationOptions,
  type ControlPlaneOperationResult,
  parseControlPlaneResponse,
} from "./operation-result";

export interface McpOperationAdapterOptions extends ControlPlaneHcOptions {
  delegationSecret?: string;
}

export interface McpOperationAdapter {
  callOperationById(
    operationId: string,
    input: unknown,
    options?: McpOperationCallOptions,
  ): Promise<ControlPlaneOperationResult>;
}

export interface McpOperationCallOptions extends ControlPlaneOperationOptions {
  delegation?: McpDelegationActor;
}

export class McpOperationInvalidParamsError extends Error {
  readonly argument: string;
  readonly errorResponse: ErrorResponse;

  constructor(argument: string, value: unknown) {
    const missing = value === undefined;
    const detail = missing
      ? `Missing required argument "${argument}".`
      : `Argument "${argument}" must be a string.`;
    super(detail);
    this.name = "McpOperationInvalidParamsError";
    this.argument = argument;
    this.errorResponse = {
      code: "VALIDATION_ERROR",
      message: detail,
      details: {
        issues: [{ path: [argument], message: missing ? "required" : "must be a string" }],
      },
    };
  }
}

export function createMcpOperationAdapter(
  options: McpOperationAdapterOptions,
): McpOperationAdapter {
  const requestFetch = withoutCredentialRedirect(options.fetch ?? fetch);

  return {
    async callOperationById(operationId, input, callOptions: McpOperationCallOptions | undefined) {
      const route = getRoute(operationId);
      if (!route) {
        throw new Error(`control-plane-sdk: unknown operation "${operationId}"`);
      }

      const hcOptions = withAuthorization(options, callOptions);
      const request = buildRequest(
        route,
        new URL(options.baseUrl),
        input,
        callOptions?.delegation ? null : hcOptions.authorization,
      );
      if (callOptions?.delegation) {
        request.headers.set(
          MCP_DELEGATION_HEADER,
          await createMcpDelegationHeader({
            operationId,
            actor: scopedDelegationActor(route, input, callOptions.delegation),
            request,
            secret: requiredDelegationSecret(options.delegationSecret),
          }),
        );
      }
      const response = await requestFetch(request);

      return parseControlPlaneResponse(response, operationId, route.output);
    },
  };
}

function scopedDelegationActor(
  route: ApiRouteContract,
  input: unknown,
  actor: NonNullable<McpOperationCallOptions["delegation"]>,
): McpDelegationActor {
  const record = inputRecord(input);
  const targets = [
    route.path.includes(":orgId") ? scopeTarget("org", record.orgId) : null,
    route.path.includes(":appId") ? scopeTarget("app", record.appId) : null,
  ].filter((target): target is string => target !== null);
  return {
    subject: actor.subject,
    // Narrowed to the union of the route's Org and App targets. The door is not
    // narrowable: it says who the caller is, not what they may reach.
    authDoor: actor.authDoor,
    ...(actor.liveMembership ? { liveMembership: true } : {}),
    // Identifies the credential, not its reach: the receiving surface re-reads
    // the token's grants, so it travels unnarrowed with the door.
    ...(actor.personalAccessTokenId && actor.personalAccessTokenHash
      ? {
          personalAccessTokenId: actor.personalAccessTokenId,
          personalAccessTokenHash: actor.personalAccessTokenHash,
        }
      : {}),
    scopes:
      targets.length === 0
        ? actor.scopes
        : actor.scopes.filter((scope) =>
            targets.some((target) => scopeMatchesTarget(scope, target)),
          ),
  };
}

function scopeTarget(kind: "org" | "app", id: unknown): string | null {
  if (typeof id !== "string") return null;
  // An App slug may match any App authority the actor holds, but never Org
  // authority. The Control Plane narrows that union after membership resolution.
  if (kind === "app" && !id.startsWith("app_")) return "app:";
  return `${kind}:${id}:`;
}

function scopeMatchesTarget(scope: string, target: string): boolean {
  if (target === "app:") return /^app:app_[^:]+:(owner|admin|member)$/.test(scope);
  const role = scope.slice(target.length);
  return scope.startsWith(target) && USER_ROLES.has(role);
}

const USER_ROLES = new Set<string>(userRoles);

function requiredDelegationSecret(secret: string | undefined): string {
  if (!secret) throw new Error("control-plane-sdk: MCP delegation secret is required");
  return secret;
}

function buildRequest(
  route: ApiRouteContract,
  baseUrl: URL,
  input: unknown,
  authorization: string | null | undefined,
): Request {
  const url = resolveControlPlaneUrl(baseUrl, buildPath(route, input));
  if (route.operationId === "app_attention_rollup_get") {
    url.searchParams.set("include", "unavailableRuns");
  }
  appendQuery(url, route, input);
  const body = bodyForRoute(route, input);
  const headers = new Headers({ accept: "application/json" });

  if (authorization) {
    headers.set("authorization", authorization);
  }
  if (body !== undefined) {
    headers.set("content-type", "application/json");
  }
  applyIdempotencyHeader(route, headers, input);

  return new Request(url, {
    method: route.method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/**
 * One rule, one behaviour: the MCP path lifts the key through the same helper the
 * typed clients use, so a `required` route with no key fails here rather than
 * shipping a request the Worker can only reject (ADR-0036, SPL-266).
 */
function applyIdempotencyHeader(route: ApiRouteContract, headers: Headers, input: unknown): void {
  const record = inputRecord(input);
  const bodyFields = new Set(
    objectSchemaKeys(jsonMediaTypeSchema(route.openapi.request?.body?.content)),
  );
  const key = ownValue(record, idempotencyInputField(bodyFields));
  const lifted = withIdempotencyHeader(
    route.operationId,
    {},
    typeof key === "string" ? key : undefined,
  );
  for (const [name, value] of Object.entries(lifted.headers ?? {})) {
    headers.set(name, value);
  }
}

function buildPath(route: ApiRouteContract, input: unknown): string {
  const record = inputRecord(input);
  return route.path.replace(/:([A-Za-z0-9_]+)/g, (_match, key: string) => {
    const value = ownValue(record, key);
    if (typeof value !== "string") {
      throw new McpOperationInvalidParamsError(key, value);
    }
    return encodeURIComponent(value);
  });
}

function appendQuery(url: URL, route: ApiRouteContract, input: unknown): void {
  const record = inputRecord(input);
  for (const key of objectSchemaKeys(route.openapi.request?.query)) {
    const value = ownValue(record, key);
    if (value !== undefined && value !== null) {
      url.searchParams.set(key, String(value));
    }
  }
}

function ownValue(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function bodyForRoute(route: ApiRouteContract, input: unknown): unknown {
  const rawBodySchema = jsonMediaTypeSchema(route.openapi.request?.body?.content);
  if (!isSchema(rawBodySchema)) {
    return undefined;
  }

  // Path/query keys and a header-only idempotency key do not belong in JSON.
  // Strip them so a VALIDATION_ERROR names only caller-sent body keys, not
  // injected transport context. Fields declared in both places, such as
  // CreateFlag's `appId`, stay in JSON.
  const bodyDeclared = new Set(objectSchemaKeys(rawBodySchema));
  const idempotencyField = idempotencyInputField(bodyDeclared);
  const routeOnlyKeys = [
    ...pathParamNames(route.path),
    ...objectSchemaKeys(route.openapi.request?.query),
    ...(route.idempotency !== "none" && !bodyDeclared.has(idempotencyField)
      ? [idempotencyField]
      : []),
  ].filter((key) => key.length > 0 && !bodyDeclared.has(key));

  // The body goes out as the caller wrote it, never re-parsed through the
  // bundled schema: a strip-mode parse would silently drop a field a newer
  // Worker accepts. The Worker is the one judge of the body.
  return stripKeys(input, routeOnlyKeys);
}

function isSchema(schema: unknown): boolean {
  return typeof (schema as { safeParse?: unknown } | undefined)?.safeParse === "function";
}

function inputRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

function pathParamNames(path: string): string[] {
  return [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map((match) => match[1] ?? "");
}

function objectSchemaKeys(schema: unknown): string[] {
  if (schema instanceof z.ZodDiscriminatedUnion) return schema.options.flatMap(objectSchemaKeys);
  const shape = (schema as { shape?: unknown } | undefined)?.shape;
  return shape && typeof shape === "object" ? Object.keys(shape) : [];
}

function idempotencyInputField(
  bodyFields: ReadonlySet<string>,
): "idempotencyKey" | "idempotency_key" {
  return bodyFields.has("idempotencyKey") ? "idempotencyKey" : "idempotency_key";
}

function stripKeys(input: unknown, keys: readonly string[]): unknown {
  const record = inputRecord(input);
  const stripped: Record<string, unknown> = {};
  const excluded = new Set(keys);
  for (const [key, value] of Object.entries(record)) {
    if (!excluded.has(key)) {
      stripped[key] = value;
    }
  }
  return stripped;
}

export type { ControlPlaneOperationOptions, ControlPlaneOperationResult, ErrorResponse };
