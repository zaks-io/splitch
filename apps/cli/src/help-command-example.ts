import { commandHelpArguments } from "./command-positionals.js";
import type { CliCommandDefinition } from "./command-registry.js";
import { bodyJsonExampleFlags } from "./help-body-json.js";
import { oneTimeSecretDescriptor } from "./one-time-secret-output.js";
import { personalAccessTokenExample } from "./personal-access-token-help.js";

export function commandExample(command: CliCommandDefinition): string {
  const tokenExample = personalAccessTokenExample(command.operationId);
  if (tokenExample) return tokenExample;
  const simpleExample = simpleCommandExample(command);
  if (simpleExample) return simpleExample;
  if (command.kind === "flags_verify")
    return "splitch flags verify checkout --targeting-key workspace-123 --id-type workspace --json";
  const parts = ["splitch", ...command.path, ...commandHelpArguments(command)];
  const suffix = oneTimeSecretDescriptor(command.operationId)
    ? ["--output-file", "<secret-file>", "--json"]
    : ["--json"];
  if (command.operationId === "flags_test_eval") {
    parts.push("--targeting-key", "workspace-123", "--id-type", "workspace");
  } else {
    const examples = bodyJsonExampleFlags(command);
    if (examples.length > 0) {
      return examples
        .map((body) => [...parts, "--body-json", `'${body}'`, ...suffix].join(" "))
        .join("\n  ");
    }
  }
  return [...parts, ...suffix].join(" ");
}

function simpleCommandExample(command: CliCommandDefinition): string | undefined {
  switch (command.path.join(" ")) {
    case "orgs create":
      return 'splitch orgs create --name "My Org" --json';
    case "apps list":
      return "splitch apps list --org <organization> --json";
    case "apps create":
      return 'splitch apps create --org <organization> --name "My App" --json';
    case "apps update":
      return 'splitch apps update --name "Checkout" --json';
    case "envs create":
      return "splitch envs create --key pr-123 --temporary --from prod --expires-at 3d --json";
    case "envs sync":
      return "splitch envs sync --env pr-123 --from dev --json";
    case "envs update":
      return 'splitch envs update --name "Production" --json';
    case "flags create":
      return "splitch flags create --key checkout --variants on,off --lifecycle-class release --owner checkout-team --expires-at 2027-01-01T00:00:00Z --json";
    case "flags list":
      return "splitch flags list --json";
    case "flags update":
      return 'splitch flags update <flag-id-or-key> --name "Checkout" --json';
    case "flag-config update":
      return "splitch flag-config update <flag-id-or-key> --enabled true --rollout 100 --json";
    case "flag-targeting-rules add":
      return "splitch flag-targeting-rules add checkout --when plan=enterprise --serve on --json";
    case "cloudflare setup":
      return "splitch cloudflare setup --env production --json";
    case "cloudflare status":
      return "splitch cloudflare status --env production --json";
    case "cloudflare remove":
      return "splitch cloudflare remove --env production --json";
    default:
      return undefined;
  }
}
