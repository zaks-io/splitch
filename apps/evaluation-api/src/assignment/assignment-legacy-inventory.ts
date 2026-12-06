import { assignmentWriterName } from "@splitch/contracts";
import {
  INITIAL_APP_IDENTITY_KEY_VERSION,
  isAppIdentityKeyVersion,
  keyVersionOf,
} from "@splitch/privacy";
import {
  type AssignmentSnapshotEnv,
  assignmentSnapshotPreparing,
  parseLegacyAssignmentEntity,
} from "./assignment-legacy-snapshot";
import {
  appDeletionSagaCrossedBoundary,
  readAppDeletionSaga,
  SAGA_DELETION_COMPLETE_KEY,
} from "./holdover-write-app-deletion-saga-storage";
import {
  currentInventoryIdentityVersion,
  registerAppInventoryEntity,
} from "./holdover-write-app-inventory";
import type { AssignmentWriterNamespace } from "./kv-assignment-store";

export async function importLegacyAssignmentEntity(
  request: Request,
  appId: string | undefined,
  storage: DurableObjectStorage,
  env: AssignmentSnapshotEnv & { ASSIGNMENT_STORE_WRITER?: AssignmentWriterNamespace },
): Promise<Response> {
  if (!assignmentSnapshotPreparing(env)) return new Response(null, { status: 404 });
  const entity = parseLegacyAssignmentEntity(await request.json());
  if (entity.appId !== appId) return new Response(null, { status: 400 });
  const active = await currentInventoryIdentityVersion(storage);
  // A destructive reset leaves only the newly minted App epoch. The App can
  // fence a snapshot address even if no Entity writer existed during the purge.
  if (
    active !== undefined &&
    isAppIdentityKeyVersion(active) &&
    active !== INITIAL_APP_IDENTITY_KEY_VERSION &&
    keyVersionOf(entity.targetingKeyHash) !== active
  ) {
    return Response.json({ status: "fenced" });
  }
  const writers = env.ASSIGNMENT_STORE_WRITER;
  if (!writers) throw new Error("ASSIGNMENT_STORE_WRITER is required for snapshot preparation");

  // Use the ordinary durable inventory so reset and deletion also find imported writers.
  const registered = await registerAppInventoryEntity(storage, {
    idType: entity.idType,
    targetingKeyHash: entity.targetingKeyHash,
  });
  if (registered.status === "suppressed") {
    const saga = await readAppDeletionSaga(storage);
    const deletionComplete = (await storage.get<boolean>(SAGA_DELETION_COMPLETE_KEY)) === true;
    const permanentlyFenced =
      deletionComplete || (saga !== null && appDeletionSagaCrossedBoundary(saga));
    return Response.json({ status: "fenced", retryRequired: !permanentlyFenced });
  }
  return writers
    .get(writers.idFromName(assignmentWriterName(entity)))
    .fetch("https://assignment-store.local/import-legacy", {
      method: "POST",
      body: JSON.stringify(entity),
    });
}
