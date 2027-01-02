import { DurableObject } from "cloudflare:workers";
import { DeliveryResetLock } from "@splitch/privacy";
import { importLegacyAssignmentEntity } from "./assignment-legacy-inventory";
import { type AssignmentSnapshotEnv, assignmentSnapshotReady } from "./assignment-legacy-snapshot";
import type { AssignmentKv } from "./assignment-store";
import {
  type HoldoverWriteAppAssignmentEnv,
  putHoldoverWriteAppAssignment,
} from "./holdover-write-app-assignment";
import {
  parseAppIdBody,
  parseDeletionBody,
  parseMarkD1Body,
} from "./holdover-write-app-deletion-input";
import {
  checkpointAppDeletionCancelStep,
  checkpointAppDeletionFinalizeStep,
  markAppDeletionSagaD1Deleted,
  planAppDeletionCancelStep,
  planAppDeletionFinalizeStep,
  prepareAppDeletionSaga,
  readAppDeletionSaga,
} from "./holdover-write-app-deletion-saga";
import type { HoldoverWriteAppDeletionSaga } from "./holdover-write-app-deletion-saga-storage";
import {
  completeHoldoverWriteAppIdentityReset,
  prepareHoldoverWriteAppIdentityReset,
} from "./holdover-write-app-identity-reset";
import type { HoldoverWriteAppInventoryNamespace } from "./holdover-write-app-inventory";
import {
  purgeAppDeletionEntityOutbox,
  resumeAppDeletionEntityAlarms,
} from "./holdover-write-app-inventory-entity-port";
import { handleHoldoverWriteAppInventoryFetch } from "./holdover-write-app-inventory-fetch";
import type { HoldoverWriteOutboxNamespace } from "./holdover-write-outbox";

export interface HoldoverWriteAppInventoryEnv
  extends HoldoverWriteAppAssignmentEnv,
    AssignmentSnapshotEnv {
  ASSIGNMENTS_KV: AssignmentKv;
  HOLDOVER_WRITE_OUTBOX?: HoldoverWriteOutboxNamespace;
  HOLDOVER_WRITE_APP_INVENTORY?: HoldoverWriteAppInventoryNamespace;
}

const SAGA_RETRY_DELAY_MS = 1_000;
/** Bounds one drain so the caller's request returns; the alarm continues a larger App. */
const FINALIZE_DRAIN_BUDGET_MS = 10_000;

/**
 * One Durable Object per App: indexes Entity holdover-write outboxes and owns
 * the durable App deletion saga (prepare → finalize / cancel). Assignment writer calls
 * share admission. The legacy Entity outboxes call back into this inventory,
 * so saga calls to those outboxes stay outside the exclusive section.
 */
export class HoldoverWriteAppInventoryDurableObject extends DurableObject<HoldoverWriteAppInventoryEnv> {
  private readonly lock = new DeliveryResetLock();

  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    switch (`${request.method} ${pathname}`) {
      case "POST /import-legacy":
        return this.lock.shared(() =>
          importLegacyAssignmentEntity(request, this.ctx.id.name, this.ctx.storage, this.env),
        );
      case "POST /put-assignment":
        return this.lock.shared(() => this.assign(request, "put"));
      case "POST /reserve-assignment":
        return this.lock.shared(() => this.assign(request, "reserve"));
      case "POST /register":
      case "GET /suppressed":
        return this.lock.shared(() => this.inventory(request));
      case "GET /status":
      case "POST /mark-entity-purged":
        return this.lock.exclusive(() => this.inventory(request));
      case "POST /begin-deletion":
        return this.lock.exclusive(() => this.beginDeletion(request));
      case "POST /mark-d1-deleted":
        return this.lock.exclusive(() => this.markD1Deleted(request));
      case "POST /cancel-deletion":
        return this.cancelDeletion(request);
      case "POST /complete-identity-reset":
        return this.completeIdentityReset(request);
      case "POST /finalize-deletion":
        return this.finalizeDeletion(request);
      default:
        return new Response("not found", { status: 404 });
    }
  }

  override async alarm(): Promise<void> {
    await this.handleAlarm();
  }

  private inventory(request: Request): Promise<Response> {
    return handleHoldoverWriteAppInventoryFetch(this.ctx.storage, request);
  }

  private async assign(request: Request, mode: "put" | "reserve"): Promise<Response> {
    if (!(await assignmentSnapshotReady(this.env))) {
      return Response.json({ error: "Assignment legacy snapshot is unverified" }, { status: 503 });
    }
    const appId = this.ctx.id.name;
    if (!appId) throw new Error("App inventory Durable Object must be named");
    return putHoldoverWriteAppAssignment(this.ctx.storage, this.env, appId, request, mode);
  }

  private async handleAlarm(): Promise<void> {
    const saga = await this.lock.exclusive(() => readAppDeletionSaga(this.ctx.storage));
    if (saga === null) return;
    if (saga.phase === "preparing" || saga.phase === "canceling") {
      await this.advanceCancel(saga.appId, saga.generationId);
      return;
    }
    if (saga.phase === "d1_deleted" || saga.phase === "finalizing") {
      await this.drainFinalize(saga.appId, saga.generationId);
      return;
    }
    await this.clearInertAlarm(saga);
  }

  private async clearInertAlarm(saga: HoldoverWriteAppDeletionSaga): Promise<void> {
    await this.lock.exclusive(async () => {
      const current = await readAppDeletionSaga(this.ctx.storage);
      if (current?.generationId === saga.generationId && current.phase === saga.phase) {
        await this.ctx.storage.deleteAlarm();
      }
    });
  }

  private async beginDeletion(request: Request): Promise<Response> {
    const parsed = await parseDeletionBody(request);
    if (!parsed.ok) return parsed.response;
    await prepareHoldoverWriteAppIdentityReset(this.ctx.storage, parsed.generationId);
    await this.ctx.storage.setAlarm(Date.now() + SAGA_RETRY_DELAY_MS);
    try {
      const result = await prepareAppDeletionSaga(
        this.ctx.storage,
        this.env.ASSIGNMENTS_KV,
        parsed.appId,
        parsed.generationId,
        parsed.deleteBeforeTsMs,
        null,
      );
      const saga = await readAppDeletionSaga(this.ctx.storage);
      if (saga?.phase !== "canceling" && saga?.phase !== "preparing") {
        await this.ctx.storage.deleteAlarm();
      }
      return Response.json({
        suppressed: true,
        generationId: saga?.generationId ?? parsed.generationId,
        deletionComplete: result.deletionComplete,
        deleteBeforeTsMs: parsed.deleteBeforeTsMs,
        entities: [],
        sagaPhase: saga?.phase ?? (result.deletionComplete ? "completed" : "prepared"),
      });
    } catch (cause) {
      return Response.json(
        { error: cause instanceof Error ? cause.message : String(cause) },
        { status: 400 },
      );
    }
  }

  private async cancelDeletion(request: Request): Promise<Response> {
    const parsed = await parseAppIdBody(request, this.ctx.id.name);
    if (!parsed.ok) return parsed.response;
    try {
      const result = await this.advanceCancel(parsed.appId, parsed.generationId);
      return Response.json({
        cancelled: result.cancelled,
        done: result.done,
        entities: result.entities,
        sagaPhase: result.sagaPhase,
      });
    } catch (cause) {
      return Response.json(
        { error: cause instanceof Error ? cause.message : String(cause) },
        { status: 400 },
      );
    }
  }

  private async completeIdentityReset(request: Request): Promise<Response> {
    return completeHoldoverWriteAppIdentityReset(
      this.ctx.storage,
      request,
      this.ctx.id.name,
      (run) => this.lock.exclusive(run),
      (appId, resetId) => this.advanceCancel(appId, resetId),
    );
  }

  private async markD1Deleted(request: Request): Promise<Response> {
    const parsed = await parseMarkD1Body(request);
    if (!parsed.ok) return parsed.response;
    try {
      const retryAt = Date.now() + SAGA_RETRY_DELAY_MS;
      const saga = await this.ctx.storage.transaction(async (transaction) => {
        const next = await markAppDeletionSagaD1Deleted(
          transaction,
          parsed.appId,
          parsed.generationId,
          parsed.deleteBeforeTsMs,
        );
        await (next.phase === "completed"
          ? transaction.deleteAlarm()
          : transaction.setAlarm(retryAt));
        return next;
      });
      return Response.json(saga);
    } catch (cause) {
      return Response.json(
        { error: cause instanceof Error ? cause.message : String(cause) },
        { status: 400 },
      );
    }
  }

  private async finalizeDeletion(request: Request): Promise<Response> {
    const parsed = await parseMarkD1Body(request);
    if (!parsed.ok) return parsed.response;
    try {
      const result = await this.drainFinalize(
        parsed.appId,
        parsed.generationId,
        parsed.deleteBeforeTsMs,
      );
      return Response.json(result);
    } catch (cause) {
      return Response.json(
        { error: cause instanceof Error ? cause.message : String(cause) },
        { status: 400 },
      );
    }
  }

  private async advanceCancel(appId: string, generationId: string | null) {
    const plan = await this.lock.exclusive(async () => {
      const current = await readAppDeletionSaga(this.ctx.storage);
      if (
        current !== null &&
        current.generationId !== generationId &&
        !(current.generationId === null && typeof generationId === "string")
      ) {
        return { done: true, cancelled: false, step: null } as const;
      }
      await this.armRetry();
      return planAppDeletionCancelStep(
        this.ctx.storage,
        this.env.ASSIGNMENTS_KV,
        appId,
        generationId,
      );
    });
    const step = plan.step;
    if (step) {
      await resumeAppDeletionEntityAlarms(this.env.HOLDOVER_WRITE_OUTBOX, step);
      await this.lock.exclusive(() => checkpointAppDeletionCancelStep(this.ctx.storage, step));
    }
    return this.lock.exclusive(async () => {
      const saga = await readAppDeletionSaga(this.ctx.storage);
      const done = !plan.cancelled ? plan.done : saga === null;
      if (saga === null && plan.cancelled) await this.ctx.storage.deleteAlarm();
      return {
        done,
        cancelled: plan.cancelled,
        entities: saga?.cancelResumePending ?? [],
        sagaPhase: saga?.phase ?? null,
      };
    });
  }

  private async drainFinalize(
    appId: string,
    generationId: string | null,
    deleteBeforeTsMs?: number,
  ): Promise<{ readonly done: boolean }> {
    const deadline = Date.now() + FINALIZE_DRAIN_BUDGET_MS;
    let result: { readonly done: boolean };
    do {
      result = await this.advanceFinalize(appId, generationId, deleteBeforeTsMs);
    } while (!result.done && Date.now() < deadline);
    return result;
  }

  private async advanceFinalize(
    appId: string,
    generationId: string | null,
    deleteBeforeTsMs?: number,
  ): Promise<{ readonly done: boolean }> {
    const plan = await this.lock.exclusive(async () => {
      await this.armRetry();
      return planAppDeletionFinalizeStep(this.ctx.storage, appId, generationId, deleteBeforeTsMs);
    });
    if (!plan.done) {
      await purgeAppDeletionEntityOutbox(
        this.env.HOLDOVER_WRITE_OUTBOX,
        plan.step,
        this.env.ASSIGNMENT_STORE_WRITER,
      );
      await this.lock.exclusive(() =>
        checkpointAppDeletionFinalizeStep(this.ctx.storage, plan.step),
      );
    }
    const completed = await this.lock.exclusive(async () => {
      const saga = await readAppDeletionSaga(this.ctx.storage);
      const done = saga?.phase === "completed";
      if (done) await this.ctx.storage.deleteAlarm();
      return done;
    });
    return { done: completed };
  }

  private armRetry(): Promise<void> {
    return this.ctx.storage.setAlarm(Date.now() + SAGA_RETRY_DELAY_MS);
  }
}
