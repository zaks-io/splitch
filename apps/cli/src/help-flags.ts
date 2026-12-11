import type { CliCommandDefinition, META_COMMANDS } from "./command-registry.js";
import { environmentHelpFlags } from "./environment-help.js";
import { commandHasBodyJson } from "./help-body-json.js";
import { toolByOperation } from "./help-command-description.js";
import { deleteModeHelpFlags } from "./help-delete-flags.js";
import { oneTimeSecretDescriptor } from "./one-time-secret-output.js";
import { personalAccessTokenHelpFlags } from "./personal-access-token-help.js";
import { queryHelpFlags } from "./query-flags.js";

export interface HelpFlag {
  readonly syntax: string;
  readonly type: string;
  readonly defaultValue: string;
  readonly description: string;
}

export function commandFlags(command: CliCommandDefinition): HelpFlag[] {
  const fields = inputFields(command.operationId);
  const flags = scopeFlags(command, fields);
  flags.push(...operationFlags(command));
  flags.push(...queryHelpFlags(command.operationId));
  if (commandHasBodyJson(command)) {
    flags.push(
      flag(
        "--body-json <json>",
        "JSON object",
        "none",
        "Request body fields; see Request body below.",
      ),
    );
  }
  if (fields.has("idempotency_key") || fields.has("idempotencyKey")) {
    flags.push(
      flag("--idempotency-key <key>", "string", "generated", "Stable retry key for this mutation."),
    );
  }
  if (oneTimeSecretDescriptor(command.operationId)) {
    flags.push(
      flag(
        "--output-file <path>",
        "string",
        "required",
        "Write the once-only secret to a new 0600 file; it is never printed.",
      ),
    );
  }
  if (command.supportsConfirm)
    flags.push(flag("--confirm", "boolean", "false", "Approve and apply a Policy-gated change."));
  flags.push(...deleteModeHelpFlags(command));
  flags.push(flag("--json", "boolean", "false", "Write machine-readable JSON to stdout."));
  flags.push(helpFlag());
  return flags;
}

function scopeFlags(command: CliCommandDefinition, fields: ReadonlySet<string>): HelpFlag[] {
  const flags: HelpFlag[] = [];
  if (showsAppFlag(command))
    flags.push(flag("--app <app>", "string", "SPLITCH_APP or config", "App ID or slug."));
  flags.push(...environmentScopeFlags(command, fields));
  if (fields.has("orgId"))
    flags.push(flag("--org <organization>", "string", "none", "Organization ID."));
  if (fields.has("name")) flags.push(flag("--name <name>", "string", "none", "Resource name."));
  if (fields.has("key")) {
    const description = command.operationId === "flags_create" ? "Flag KEY." : "Resource key.";
    flags.push(flag("--key <key>", "string", "none", description));
  }
  flags.push(...selectorFlags(command, fields));
  return flags;
}

function showsAppFlag(command: CliCommandDefinition): boolean {
  return command.needsApp || command.operationId === "principal_flags_list";
}

function environmentScopeFlags(
  command: CliCommandDefinition,
  fields: ReadonlySet<string>,
): readonly HelpFlag[] {
  if (command.needsEnvironment) {
    return [
      flag("--env <environment>", "string", "SPLITCH_ENV or config", "Environment ID or key."),
    ];
  }
  if (
    command.operationId === "flags_list" ||
    command.operationId === "flags_get" ||
    command.operationId === "principal_flags_list"
  ) {
    const description =
      command.operationId === "flags_get"
        ? "Limit hydrated Configurations to one Environment; cannot be combined with --summary."
        : "Limit hydrated Configurations to one Environment; --summary selects its compact Configuration.";
    return [flag("--env <environment>", "string", "none", description)];
  }
  if (fields.has("environmentId")) {
    return [
      flag(
        "--env <environment>",
        "string",
        "none",
        "Optional Environment ID or key filter (Policy context).",
      ),
    ];
  }
  return [];
}

function selectorFlags(
  command: CliCommandDefinition,
  fields: ReadonlySet<string>,
): readonly HelpFlag[] {
  if (!fields.has("by") && command.kind !== "flags_verify") return [];
  const allowedValues = command.operationId === "flags_get" ? "id or key" : "id";
  return [
    flag(
      "--by <mode>",
      "string",
      "automatic",
      `Allowed: ${allowedValues}. Resolve a canonical-looking selector explicitly.`,
    ),
  ];
}

function operationFlags(command: CliCommandDefinition): HelpFlag[] {
  if (command.kind === "cloudflare_setup") {
    return [
      flag(
        "--wrangler-env <name>",
        "string",
        "--env value",
        "Application Wrangler environment that receives the SPLITCH binding; recorded for status, remove, and reruns.",
      ),
      flag(
        "--top-level",
        "boolean",
        "false",
        "Bind SPLITCH into top-level services even when the application config also defines env; cannot be combined with --wrangler-env.",
      ),
      flag(
        "--worker-name <name>",
        "string",
        "splitch-config-<app>-<env>",
        "Cloudflare Worker name for this integration (must start with splitch-config-, max 63 chars); recorded for status, remove, and reruns.",
      ),
    ];
  }
  if (command.kind === "flag_targeting_rules_add") {
    return [
      flag(
        "--when <attr=value>",
        "string (repeatable)",
        "none",
        "String equality Condition. Repeat to AND more. Number or boolean values require replace --body-json.",
      ),
      flag(
        "--serve <variant>",
        "string",
        "none",
        "Catalog Variant name to serve when the Conditions match.",
      ),
    ];
  }
  const environmentFlags = environmentHelpFlags(command.operationId);
  if (environmentFlags.length > 0) return environmentFlags;
  const tokenFlags = personalAccessTokenHelpFlags(command.operationId);
  if (tokenFlags.length > 0) return tokenFlags;
  switch (command.operationId) {
    case "flags_list":
    case "flags_get":
    case "principal_flags_list":
      return [
        flag(
          "--summary",
          "boolean",
          "false",
          "Print compact human columns instead of complete per-Environment Configurations; cannot be combined with --json.",
        ),
      ];
    case "flags_create":
      return [
        flag("--variants <names>", "comma-separated strings", "none", "Boolean Variant names."),
        ...flagLifecycleHelp("none"),
      ];
    case "flags_update":
      return flagLifecycleHelp("current value");
    case "flags_promote":
      return [flag("--from-environment-id <id>", "string", "none", "Source Environment ID.")];
    case "flag_changes_list":
    case "flag_changes_export":
      return [
        flag(
          "--from-environment-id <id>",
          "string",
          "none",
          "Source Environment ID of a promotion; requires --to-environment-id.",
        ),
      ];
    case "flag_config_update":
      return [
        flag("--enabled <boolean>", "boolean", "current value", "Set the Flag enabled state."),
        flag(
          "--rollout <percent|none>",
          "number | none",
          "current value",
          "Send 0-100% of fall-through traffic to the one non-Default available Variant; the rest serves the Default Variant. Use none to clear the rollout.",
        ),
      ];
    case "flags_test_eval":
    case "sdk_verify":
      return [
        flag("--targeting-key <key>", "string", "none", "Entity Targeting Key."),
        flag("--id-type <type>", "string", "user", "Entity identity type."),
        flag(
          "--context-json <json>",
          "JSON object",
          '{"attributes":{}}',
          "Evaluation Context fields; typed flags take precedence.",
        ),
      ];
    default:
      return [];
  }
}

function flagLifecycleHelp(defaultValue: string): HelpFlag[] {
  return [
    flag(
      "--lifecycle-class <class>",
      "ops | permission | release | experiment",
      defaultValue,
      "Why the Flag exists. Defaults to release on create; use ops for a kill switch or permission for an entitlement gate (both permanent).",
    ),
    flag(
      "--owner <owner>",
      "string",
      defaultValue,
      "Person or team that removes the Flag. Release and experiment Flags default to you.",
    ),
    flag(
      "--expires-at <date-time>",
      "ISO 8601 date-time",
      defaultValue,
      "When the Flag is due for removal (release defaults to 90 days, experiment to 30); expired Flags appear in splitch expired-flags list. On update, none clears it.",
    ),
  ];
}

export function metaFlags(command: (typeof META_COMMANDS)[number]): HelpFlag[] {
  const flags: HelpFlag[] = [];
  if (["login", "use", "context"].includes(command))
    flags.push(flag("--app <app>", "string", metaScopeDefault(command, "app"), "App ID or slug."));
  if (["use", "context"].includes(command))
    flags.push(
      flag(
        "--env <environment>",
        "string",
        metaScopeDefault(command, "env"),
        "Environment ID or key.",
      ),
    );
  if (command === "health")
    flags.push(
      flag(
        "--endpoint <url>",
        "URL",
        "resolved platform target origin",
        "Control Plane API base URL.",
      ),
    );
  flags.push(flag("--json", "boolean", "false", "Write machine-readable JSON to stdout."));
  flags.push(helpFlag());
  return flags;
}

export function advertisedLongFlags(flags: readonly HelpFlag[]): ReadonlySet<string> {
  return new Set(flags.flatMap((item) => item.syntax.match(/--[a-z][a-z0-9-]*/g) ?? []));
}

function metaScopeDefault(command: (typeof META_COMMANDS)[number], scope: "app" | "env"): string {
  if (command === "use") return "unchanged";
  return scope === "app" ? "SPLITCH_APP or config" : "SPLITCH_ENV or config";
}

function inputFields(operationId: string): Set<string> {
  const schema = toolByOperation.get(operationId)?.inputSchema;
  if (!schema || !("shape" in schema)) return new Set();
  return new Set(Object.keys(schema.shape as Record<string, unknown>));
}

export function formatFlags(flags: readonly HelpFlag[]): string {
  const width = Math.max(...flags.map((item) => item.syntax.length));
  return flags
    .map(
      (item) =>
        `  ${item.syntax.padEnd(width)}  [type: ${item.type}; default: ${item.defaultValue}] ${item.description}`,
    )
    .join("\n");
}

function flag(syntax: string, type: string, defaultValue: string, description: string): HelpFlag {
  return { syntax, type, defaultValue, description };
}

export function helpFlag(): HelpFlag {
  return flag("-h, --help", "boolean", "false", "Show help and exit.");
}

export function versionFlag(): HelpFlag {
  return flag("-v, --version", "boolean", "false", "Show the installed CLI version and exit.");
}
