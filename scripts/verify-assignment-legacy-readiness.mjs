import {
  verifyAssignmentSnapshotProof,
  verifyDeployedAssignmentSnapshot,
} from "./lib/assignment-legacy-readiness.mjs";
import { parseWranglerConfigFile } from "./lib/wrangler-config.mjs";

try {
  const target = process.argv[2];
  if (target !== "production" && target !== "shared-preview") {
    throw new Error("expected production or shared-preview");
  }
  const config = parseWranglerConfigFile("apps/evaluation-api/wrangler.jsonc");
  const hosted = config.env?.[target];
  const namespace = hosted?.kv_namespaces?.find(({ binding }) => binding === "ASSIGNMENTS_KV");
  if (!namespace?.id) throw new Error("ASSIGNMENTS_KV is not configured for the hosted target");
  const state = process.env.ASSIGNMENT_LEGACY_STATE;
  verifyAssignmentSnapshotProof(namespace.id, state);
  if (process.argv.includes("--deployed")) {
    verifyDeployedAssignmentSnapshot(hosted.name, namespace.id, state);
  }
  console.log(`Verified Assignment snapshot proof for ${target}`);
} catch (error) {
  console.error(`verify-assignment-legacy-readiness: ${error.message}`);
  process.exitCode = 1;
}
