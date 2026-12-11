import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { architectureDir, type WorkerName, workerApps, workerNames } from "./workspace";

const ALL_TARGETS = ["local", "shared-preview", "production"] as const;
const HOSTED_TARGETS = ["shared-preview", "production"] as const;

type TargetName = (typeof ALL_TARGETS)[number];

interface ServiceBinding {
  readonly binding?: string;
  readonly service?: string;
  readonly entrypoint?: string;
}

interface WranglerSecurityTarget {
  readonly compatibility_flags?: readonly string[];
  readonly d1_databases?: readonly { readonly binding?: string }[];
  readonly durable_objects?: { readonly bindings?: readonly { readonly name?: string }[] };
  readonly kv_namespaces?: readonly { readonly binding?: string }[];
  readonly observability?: { readonly redact_query_string?: boolean };
  readonly queues?: {
    readonly producers?: readonly unknown[];
    readonly consumers?: readonly unknown[];
  };
  readonly r2_buckets?: readonly { readonly binding?: string }[];
  readonly routes?: readonly { readonly pattern?: string; readonly custom_domain?: boolean }[];
  readonly secrets?: { readonly required?: readonly string[] };
  readonly services?: readonly ServiceBinding[];
  readonly workers_dev?: boolean;
}

interface WranglerSecurityConfig extends WranglerSecurityTarget {
  readonly env?: Readonly<Record<string, WranglerSecurityTarget | undefined>>;
}

export interface LoadedWranglerSecurity {
  readonly workers: ReadonlyMap<WorkerName, WranglerSecurityConfig>;
  readonly architectureSite: WranglerSecurityConfig;
}

function parseJsonc(path: string): WranglerSecurityConfig {
  const parsed = ts.parseConfigFileTextToJson(path, readFileSync(path, "utf8"));
  if (parsed.error !== undefined) {
    throw new Error(`${path}: ${ts.flattenDiagnosticMessageText(parsed.error.messageText, "\n")}`);
  }
  return parsed.config as WranglerSecurityConfig;
}

export function loadWranglerSecurityConfigs(): LoadedWranglerSecurity {
  const workers = new Map<WorkerName, WranglerSecurityConfig>();
  for (const worker of workerNames) {
    workers.set(worker, parseJsonc(join(workerApps[worker], "wrangler.jsonc")));
  }
  return {
    workers,
    architectureSite: parseJsonc(join(architectureDir, "wrangler.jsonc")),
  };
}

function targetOf(
  worker: string,
  config: WranglerSecurityConfig,
  target: TargetName,
): WranglerSecurityTarget {
  const resolved = target === "local" ? config : config.env?.[target];
  if (resolved === undefined) throw new Error(`${worker}: missing Wrangler target "${target}"`);
  return resolved;
}

function hasAny(items: readonly unknown[] | undefined): boolean {
  return (items?.length ?? 0) > 0;
}

function commonTargetProblems(
  label: string,
  targetName: TargetName,
  config: WranglerSecurityConfig,
  target: WranglerSecurityTarget,
): string[] {
  const problems: string[] = [];
  if (targetName !== "local" && target.workers_dev !== false) {
    problems.push(`${label}: hosted target must set workers_dev: false`);
  }
  // Wrangler inherits `observability` as a whole object, so a target override replaces top-level fields.
  const observability = target.observability ?? config.observability;
  if (observability?.redact_query_string !== true) {
    problems.push(`${label}: observability.redact_query_string must be true`);
  }
  return problems;
}

function analysisProblems(label: string, target: WranglerSecurityTarget): string[] {
  const problems: string[] = [];
  if (hasAny(target.routes)) problems.push(`${label}: analysis-api must remain binding-only`);
  if (hasAny(target.d1_databases)) problems.push(`${label}: analysis-api must not bind D1`);
  return problems;
}

function mcpServiceProblems(
  label: string,
  targetName: TargetName,
  services: readonly ServiceBinding[],
): string[] {
  const expectedService =
    targetName === "shared-preview"
      ? "splitch-control-plane-api-shared-preview"
      : "splitch-control-plane-api";
  return services
    .filter(
      (svc) =>
        svc.binding !== "CONTROL_PLANE_API" ||
        svc.service !== expectedService ||
        svc.entrypoint !== "McpEntrypoint",
    )
    .map(
      (svc) =>
        `${label}: mcp-server may bind only CONTROL_PLANE_API -> ${expectedService}.McpEntrypoint ` +
        `(found ${svc.binding ?? "unnamed"} -> ${svc.service ?? "unknown"}.${svc.entrypoint ?? "default"})`,
    );
}

function mcpProblems(
  label: string,
  targetName: TargetName,
  target: WranglerSecurityTarget,
): string[] {
  const problems: string[] = [];
  const kv = new Set((target.kv_namespaces ?? []).map((ns) => ns.binding));
  const secrets = target.secrets?.required ?? [];
  if (hasAny(target.d1_databases)) problems.push(`${label}: mcp-server must not bind D1`);
  if (hasAny(target.r2_buckets)) problems.push(`${label}: mcp-server must not bind R2`);
  if (kv.has("CONFIG_STORE") || kv.has("CREDENTIAL_STORE")) {
    problems.push(`${label}: mcp-server must not bind CONFIG_STORE or CREDENTIAL_STORE`);
  }
  if (secrets.some((secret) => secret.startsWith("TINYBIRD_"))) {
    problems.push(`${label}: mcp-server must not require Tinybird secrets`);
  }
  return [...problems, ...mcpServiceProblems(label, targetName, target.services ?? [])];
}

function marketingProblems(label: string, target: WranglerSecurityTarget): string[] {
  const forbidden = [
    target.d1_databases,
    target.kv_namespaces,
    target.durable_objects?.bindings,
    target.r2_buckets,
    target.queues?.producers,
    target.queues?.consumers,
    target.services,
    target.secrets?.required,
  ];
  return forbidden.some(hasAny)
    ? [`${label}: marketing must bind static ASSETS only with zero secrets or stores`]
    : [];
}

function authProductionProblems(
  label: string,
  targetName: TargetName,
  target: WranglerSecurityTarget,
): string[] {
  const secrets = target.secrets?.required ?? [];
  return targetName === "production" && secrets.includes("SPLITCH_SMOKE_CLIENT_SECRET")
    ? [`${label}: production auth-api must not require SPLITCH_SMOKE_CLIENT_SECRET`]
    : [];
}

function roleSpecificProblems(
  worker: WorkerName,
  label: string,
  targetName: TargetName,
  target: WranglerSecurityTarget,
): string[] {
  if (worker === "analysis-api") return analysisProblems(label, target);
  if (worker === "mcp-server") return mcpProblems(label, targetName, target);
  if (worker === "marketing") return marketingProblems(label, target);
  if (worker === "auth-api") return authProductionProblems(label, targetName, target);
  return [];
}

function authHostedFlagProblems(loaded: LoadedWranglerSecurity): string[] {
  const authConfig = loaded.workers.get("auth-api");
  if (authConfig === undefined) {
    throw new Error("auth-api: missing loaded Wrangler security config");
  }
  return HOSTED_TARGETS.flatMap((targetName) => {
    const auth = targetOf("auth-api", authConfig, targetName);
    const flags = auth.compatibility_flags ?? authConfig.compatibility_flags ?? [];
    return flags.includes("global_fetch_strictly_public")
      ? []
      : [`auth-api (${targetName}): must enable global_fetch_strictly_public`];
  });
}

/** Enforces cross-Worker Wrangler security boundaries across local, preview, and production targets. */
export function wranglerSecurityBoundaryProblems(loaded: LoadedWranglerSecurity): string[] {
  const perWorker = [...loaded.workers].flatMap(([worker, config]) =>
    ALL_TARGETS.flatMap((targetName) => {
      const target = targetOf(worker, config, targetName);
      const label = `${worker} (${targetName})`;
      return [
        ...commonTargetProblems(label, targetName, config, target),
        ...roleSpecificProblems(worker, label, targetName, target),
      ];
    }),
  );
  const archProblems =
    loaded.architectureSite.env?.production?.workers_dev === false
      ? []
      : ["architecture (production): hosted target must set workers_dev: false"];
  return [...perWorker, ...archProblems, ...authHostedFlagProblems(loaded)];
}
