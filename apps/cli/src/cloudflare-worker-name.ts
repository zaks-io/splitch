import {
  isTopLevelBinding,
  readJsoncConfig,
  recordedWranglerEnvironment,
  SERVICE_BINDING,
} from "./cloudflare-binding.js";
import { cloudflareUsage } from "./cloudflare-error.js";
import type { CloudflareState } from "./cloudflare-files.js";
import type { ParsedInvocation } from "./parse-args.js";

export const WORKER_PREFIX = "splitch-config-";

const VALID_INTEGRATION_WORKER_NAME = /^splitch-config-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

export interface CloudflareSetupOptions {
  readonly wranglerEnv?: string;
  readonly topLevel: boolean;
  readonly workerName?: string;
}

export function isValidIntegrationWorkerName(name: string): boolean {
  return name.length <= 63 && VALID_INTEGRATION_WORKER_NAME.test(name);
}

function assertValidWorkerName(name: string): string {
  if (!isValidIntegrationWorkerName(name)) {
    throw cloudflareUsage(
      `--worker-name ${JSON.stringify(name)} must start with "${WORKER_PREFIX}", use only lowercase letters, digits, and hyphens, end with a letter or digit, and be at most 63 characters`,
    );
  }
  return name;
}

export async function defaultWorkerName(
  appConfigPath: string,
  environment: string,
  safeEnvironmentSegment: string,
): Promise<string> {
  const document = await readJsoncConfig(appConfigPath);
  const rawAppName = typeof document.name === "string" ? document.name : "";
  const appSegment = normalizeWorkerSegment(rawAppName);
  if (!appSegment) {
    throw cloudflareUsage(
      `${appConfigPath} must declare a top-level "name" containing letters or digits, or pass --worker-name`,
    );
  }
  const envSegment = normalizeWorkerSegment(safeEnvironmentSegment);
  if (!envSegment) {
    throw cloudflareUsage(
      `Environment ${JSON.stringify(environment)} does not produce a valid Worker name; pass --worker-name`,
    );
  }
  const name = `${WORKER_PREFIX}${appSegment}-${envSegment}`;
  if (name.length > 63) {
    throw cloudflareUsage(
      `App ${JSON.stringify(rawAppName)} and Environment ${JSON.stringify(environment)} produce a Worker name over 63 characters (${name}); pass --worker-name <name> starting with "${WORKER_PREFIX}"`,
    );
  }
  return name;
}

export function parseSetupOptions(invocation: ParsedInvocation): CloudflareSetupOptions {
  const wranglerEnv = invocation.flags.wranglerEnv;
  const topLevel = invocation.flags.topLevel;
  const workerName =
    invocation.flags.workerName !== undefined
      ? assertValidWorkerName(invocation.flags.workerName)
      : undefined;
  if (topLevel && wranglerEnv !== undefined) {
    throw cloudflareUsage("--top-level cannot be combined with --wrangler-env");
  }
  return { wranglerEnv, topLevel, workerName };
}

// Moving the binding would orphan the one already in the application config,
// so a different target requires an explicit remove first.
export function assertRecordedWranglerTarget(
  state: CloudflareState,
  requested: CloudflareSetupOptions,
): void {
  if (requested.topLevel) {
    if (isTopLevelBinding(state)) return;
    throw cloudflareUsage(
      `The ${state.environment} integration binds ${SERVICE_BINDING} at ${state.appBindingPath.join(".")}, not top-level services; rerun without --top-level, or run splitch cloudflare remove first`,
    );
  }
  if (
    requested.wranglerEnv === undefined ||
    requested.wranglerEnv === recordedWranglerEnvironment(state)
  )
    return;
  throw cloudflareUsage(
    `The ${state.environment} integration binds ${SERVICE_BINDING} at ${state.appBindingPath.join(".")}, not Wrangler Environment ${JSON.stringify(requested.wranglerEnv)}; rerun without --wrangler-env, or run splitch cloudflare remove first`,
  );
}

export function assertRecordedWorkerName(state: CloudflareState, requested?: string): void {
  if (requested === undefined || requested === state.workerName) return;
  throw cloudflareUsage(
    `The ${state.environment} integration uses Worker ${JSON.stringify(state.workerName)}, not ${JSON.stringify(requested)}; rerun without --worker-name, or run splitch cloudflare remove first`,
  );
}

function normalizeWorkerSegment(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}
