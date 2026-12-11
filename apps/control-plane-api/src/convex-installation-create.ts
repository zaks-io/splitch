import {
  appScope,
  type ConvexInstallationRow,
  type EnvScope,
  wasConvexInstallationCreated,
} from "@splitch/db";
import type { HandlerArgs, RouteHandler } from "@splitch/worker-runtime";
import { renderError } from "@splitch/worker-runtime";
import type { EnvironmentRow } from "./app-environment-model";
import { configurationCallbackDestinationError } from "./configuration-callback-transport";
import { verifyConfigurationCallback } from "./configuration-callback-verification";
import type { ConvexHandlerDeps } from "./convex-handlers";
import { convexPrincipalScope } from "./convex-installation-response";
import { encryptConvexSecret } from "./convex-secret";
import { resolvedEnvironment } from "./resolved-environment";
import { environmentKindUnsupported } from "./temporary-environment-errors";

export interface ConvexInstallationCreateInput {
  body: {
    installationId: string;
    callbackUrl: string;
    webhookSecret: string;
    callbackVerification?: "hmac-sha256";
  };
}
export function makeConvexInstallationCreateHandler(
  deps: ConvexHandlerDeps,
  now: () => Date,
): RouteHandler<ConvexInstallationCreateInput> {
  return (async ({ input, principal, requestId }: HandlerArgs<ConvexInstallationCreateInput>) => {
    const resolved = await installationCreateScope(deps, input, principal, requestId);
    if (resolved instanceof Response) return resolved;
    const { scope, environment } = resolved;
    const callbackError = validateCallbackUrl(input.body, requestId);
    if (callbackError) return callbackError;
    const encrypted = await encryptConvexSecret(
      input.body.webhookSecret,
      deps.webhookKek,
      deps.webhookKeyVersion,
    );
    const existing = await deps.repo.convex.getInstallation(scope, input.body.installationId);
    const verificationError = existing
      ? null
      : await validateReceiver(null, input.body, deps, now(), requestId);
    if (verificationError) return verificationError;
    const row =
      existing ??
      (await deps.repo.convex.createInstallation(scope, {
        installationId: input.body.installationId,
        callbackUrl: input.body.callbackUrl,
        secretCiphertext: encrypted.ciphertext,
        secretKeyVersion: encrypted.keyVersion,
        secretFingerprint: encrypted.fingerprint,
        now: now().toISOString(),
      }));
    return registrationResponse(
      deps,
      scope,
      environment,
      row,
      input.body,
      encrypted.fingerprint,
      now(),
      requestId,
    );
  }) satisfies RouteHandler<ConvexInstallationCreateInput>;
}

async function installationCreateScope(
  deps: ConvexHandlerDeps,
  input: unknown,
  principal: HandlerArgs<unknown>["principal"],
  requestId: string,
): Promise<Response | { scope: EnvScope; environment: EnvironmentRow | null }> {
  const scope = convexPrincipalScope(principal, requestId);
  if (scope instanceof Response) return scope;
  const cached = resolvedEnvironment(input, scope.appId, scope.environmentId);
  const environment =
    cached !== undefined
      ? cached
      : await deps.repo.identity.getEnvironment(appScope(scope.appId), scope.environmentId);
  if (environment && environment.expiresAt !== null)
    return environmentKindUnsupported(environment, "convex_installations_create", requestId);
  return { scope, environment };
}

function validateCallbackUrl(
  input: ConvexInstallationCreateInput["body"],
  requestId: string,
): Response | null {
  const error = configurationCallbackDestinationError(input.callbackUrl);
  if (error) return callbackValidationError(error, requestId);
  if (!input.callbackVerification && !new URL(input.callbackUrl).hostname.endsWith(".convex.site"))
    return callbackValidationError(
      "Custom-domain callbacks require a component with receiver verification support. Upgrade @splitch/convex and rerun install.",
      requestId,
    );
  return null;
}

function callbackValidationError(message: string, requestId: string): Response {
  return renderError(
    {
      code: "VALIDATION_ERROR",
      message,
      details: { issues: [{ path: ["body", "callbackUrl"], message }] },
    },
    { requestId },
  );
}

function installationConflict(
  row: Pick<ConvexInstallationRow, "callbackUrl" | "secretFingerprint"> | null,
  input: ConvexInstallationCreateInput["body"],
  fingerprint: string,
  requestId: string,
): Response | null {
  if (!row || (row.callbackUrl === input.callbackUrl && row.secretFingerprint === fingerprint))
    return null;
  return renderError(
    {
      code: "IDEMPOTENCY_KEY_CONFLICT",
      message: "installationId was reused with different installation content",
      details: { scope: "convex_installation", idempotencyKey: input.installationId },
    },
    { requestId },
  );
}

async function validateReceiver(
  existing: Pick<ConvexInstallationRow, "deploymentMissingAt"> | null,
  input: ConvexInstallationCreateInput["body"],
  deps: ConvexHandlerDeps,
  now: Date,
  requestId: string,
): Promise<Response | null> {
  if (!input.callbackVerification) return null;
  if (existing && !existing.deploymentMissingAt) return null;
  const verified = await verifyConfigurationCallback(input, now, deps.fetcher);
  if (verified.ok) return null;
  if (!verified.retryable) return callbackValidationError(verified.message, requestId);
  return renderError(
    { code: "SERVICE_UNAVAILABLE", message: verified.message, details: { retryAfterMs: 1_000 } },
    { requestId },
  );
}

async function registrationResponse(
  deps: ConvexHandlerDeps,
  scope: EnvScope,
  environment: EnvironmentRow | null,
  row: ConvexInstallationRow,
  input: ConvexInstallationCreateInput["body"],
  fingerprint: string,
  now: Date,
  requestId: string,
): Promise<Response> {
  const conflict = installationConflict(row, input, fingerprint, requestId);
  if (conflict) return conflict;
  const resolved = wasConvexInstallationCreated(row)
    ? row.status
    : await verifyExistingInstallation(deps, scope, row, input, fingerprint, now, requestId);
  if (resolved instanceof Response) return resolved;
  const environmentVersion = await resolveEnvironmentVersion(deps, scope, environment);
  deps.wakeDelivery?.(scope);
  // @splitch/convex 0.2.0 and earlier parse this body strictly, so any added key breaks install.
  return Response.json({
    installationId: row.installationId,
    appId: scope.appId,
    environmentId: scope.environmentId,
    environmentVersion,
    status: resolved,
  });
}

async function verifyExistingInstallation(
  deps: ConvexHandlerDeps,
  scope: EnvScope,
  row: ConvexInstallationRow,
  input: ConvexInstallationCreateInput["body"],
  fingerprint: string,
  now: Date,
  requestId: string,
): Promise<Response | ConvexInstallationRow["status"]> {
  const current = await deps.repo.convex.recordDeploymentCheck(
    scope,
    row.installationId,
    now.toISOString(),
  );
  if (!current) throw new Error("Convex registration: installation disappeared");
  const currentConflict = installationConflict(current, input, fingerprint, requestId);
  if (currentConflict) return currentConflict;
  const verificationError = await validateReceiver(current, input, deps, now, requestId);
  if (verificationError) return verificationError;
  if (!current.deploymentMissingAt || !input.callbackVerification) return current.status;
  await deps.repo.convex.reactivateDeployment(
    scope,
    row.installationId,
    current.probeToken,
    now.toISOString(),
  );
  const refreshed = await deps.repo.convex.getInstallation(scope, row.installationId);
  if (!refreshed) throw new Error("Convex registration: installation disappeared");
  return refreshed.status;
}

async function resolveEnvironmentVersion(
  deps: ConvexHandlerDeps,
  scope: EnvScope,
  environment: EnvironmentRow | null,
): Promise<number> {
  if (typeof environment?.configVersion === "number") return environment.configVersion;
  return deps.repo.convex.environmentVersion(scope);
}
