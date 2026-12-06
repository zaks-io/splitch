import { spawnSync } from "node:child_process";

export function verifyAssignmentSnapshotProof(namespaceId, state, command = runCommand) {
  if (!/^ready:[a-f0-9]{64}$/u.test(state ?? "")) {
    throw new Error("ASSIGNMENT_LEGACY_STATE must be the ready state from snapshot preparation");
  }
  const key = `assignment-legacy-proof:${state}`;
  const result = command(
    "pnpm",
    ["exec", "wrangler", "kv", "key", "get", key, "--remote", "--namespace-id", namespaceId],
    { capture: true },
  );
  if (result.stdout !== state) {
    throw new Error("ASSIGNMENT_LEGACY_STATE does not match the proof in the Assignment namespace");
  }
  return key;
}

export function verifyDeployedAssignmentSnapshot(
  workerName,
  namespaceId,
  state,
  command = runCommand,
) {
  const options = ["--name", workerName, "--json"];
  const { versions } = readJson(command, ["deployments", "status", ...options]);
  const active = versions?.filter((version) => version.percentage > 0);
  if (!active?.length) throw new Error("The Evaluation Worker has no active versions");
  for (const { version_id } of active) {
    const version = readJson(command, ["versions", "view", version_id, ...options]);
    const stateBinding = version.resources?.bindings?.find(
      (binding) => binding.name === "ASSIGNMENT_LEGACY_STATE" && binding.type === "plain_text",
    );
    const namespace = version.resources?.bindings?.find(
      (binding) => binding.name === "ASSIGNMENTS_KV" && binding.type === "kv_namespace",
    );
    if (stateBinding?.text !== state || namespace?.namespace_id !== namespaceId) {
      throw new Error("The active Evaluation version does not use the configured Assignment proof");
    }
  }
}

function readJson(command, args) {
  const { stdout } = command("pnpm", ["exec", "wrangler", ...args], { capture: true });
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error("Wrangler returned invalid JSON for the Evaluation deployment");
  }
}

function runCommand(command, args) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Could not verify the hosted Assignment snapshot");
  return result;
}
