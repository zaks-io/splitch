import { assignmentWriterName } from "@splitch/contracts";
import { keyVersionOf } from "@splitch/privacy";
import { parseHashedAssignmentPut } from "./assignment-store-input";
import { firstExposureAssignment, parseFirstExposureInput } from "./first-exposure";
import { admitAppInventoryAssignment } from "./holdover-write-app-inventory";
import type { AssignmentWriterNamespace } from "./kv-assignment-store";

export interface HoldoverWriteAppAssignmentEnv {
  ASSIGNMENT_STORE_WRITER?: AssignmentWriterNamespace;
}

export async function putHoldoverWriteAppAssignment(
  storage: DurableObjectStorage,
  env: HoldoverWriteAppAssignmentEnv,
  appId: string,
  request: Request,
  mode: "put" | "reserve" = "put",
): Promise<Response> {
  const body: unknown = await request.json();
  const firstExposure = mode === "reserve" ? parseFirstExposureInput(body) : null;
  const input =
    firstExposure === null
      ? parseHashedAssignmentPut(body)
      : firstExposureAssignment(firstExposure);
  if (input.appId !== appId) {
    return Response.json({ error: "Assignment App scope mismatch" }, { status: 400 });
  }
  if (keyVersionOf(input.targetingKeyHash) !== input.identityVersion) {
    return Response.json({ error: "Assignment identity generation mismatch" }, { status: 409 });
  }
  const admission = await storage.transaction((transaction) =>
    admitAppInventoryAssignment(
      transaction,
      { idType: input.idType, targetingKeyHash: input.targetingKeyHash },
      input.identityVersion,
    ),
  );
  if (admission.status !== "registered") {
    if (mode === "reserve") return Response.json({ status: "suppressed" });
    return Response.json(
      { error: "App identity generation changed during Assignment" },
      { status: 409 },
    );
  }
  const writers = env.ASSIGNMENT_STORE_WRITER;
  if (!writers) throw new Error("ASSIGNMENT_STORE_WRITER is required for Assignment mutation");
  const response = await writers
    .get(writers.idFromName(assignmentWriterName(input)))
    .fetch(`https://assignment-store.local/${mode}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(firstExposure ?? input),
    });
  if (!response.ok) throw new Error(`Assignment writer DO returned ${String(response.status)}`);
  return Response.json(await response.json());
}
