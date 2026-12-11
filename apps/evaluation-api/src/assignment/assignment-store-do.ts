import { DurableObject } from "cloudflare:workers";
import { assignmentWriterName } from "@splitch/contracts";
import type { EvaluationApiEnv } from "../env";
import { type ExposureQueueBindings, makeShardedExposureSink } from "../exposure-queue";
import { makeHttpExposureIngestSink } from "../exposure-redemption";
import { requireDestroyedIdentityVersions } from "./app-identity-reset-fence";
import {
  type AssignmentSnapshotEnv,
  assignmentSnapshotPreparing,
  assignmentSnapshotReady,
  parseLegacyAssignmentEntity,
  requireAssignmentSnapshot,
} from "./assignment-legacy-snapshot";
import { armAssignmentAlarm } from "./assignment-projection";
import type { AssignmentKv } from "./assignment-store";
import { parseHashedAssignmentPut } from "./assignment-store-input";
import { AssignmentStoreWriter } from "./assignment-store-writer";
import {
  type FirstExposureDelivery,
  firstExposureAssignment,
  firstExposureReceipt,
  parseFirstExposureInput,
} from "./first-exposure";
import { appHoldoverWriteSuppressKey } from "./holdover-write-outbox-core";

export interface AssignmentStoreEnv
  extends Pick<
      EvaluationApiEnv,
      "EVENT_INGEST_URL" | "EVENT_INGEST" | "SPLITCH_EVENT_INGEST_TOKEN"
    >,
    ExposureQueueBindings,
    AssignmentSnapshotEnv {
  ASSIGNMENTS_KV: AssignmentKv;
}

const FIRST_EXPOSURE_RETRY_MS = 30_000;
const UNREADY_SNAPSHOT_RETRY_MS = 60_000;

export class AssignmentStoreDurableObjectV2 extends DurableObject<AssignmentStoreEnv> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (
      request.method === "POST" &&
      (url.pathname === "/winners" || url.pathname === "/activation-winners")
    ) {
      return this.getWinners(request, url.pathname === "/activation-winners");
    }
    if (request.method === "GET" && url.pathname === "/export") {
      return Response.json(await this.exclusive(() => this.writer().exportEntity()));
    }
    if (request.method === "POST") return this.post(url.pathname, request);
    return Response.json({ error: "not found" }, { status: 404 });
  }

  private async getWinners(request: Request, forActivation: boolean): Promise<Response> {
    const input: unknown = await request.json().catch(() => null);
    const { experimentIds, identityVersion, includePending } = (
      typeof input === "object" && input !== null ? input : {}
    ) as Record<string, unknown>;
    if (
      !Array.isArray(experimentIds) ||
      !experimentIds.every((id) => typeof id === "string" && id.length > 0) ||
      typeof identityVersion !== "string" ||
      !identityVersion
    ) {
      return Response.json(
        { error: "Experiments and identity generation are required" },
        { status: 400 },
      );
    }
    return this.exclusive(async () => {
      const writer = this.writer();
      if (forActivation) {
        return Response.json(await writer.getActivationWinners(experimentIds, identityVersion));
      }
      const result = await writer.getWinners(experimentIds, identityVersion);
      return Response.json(
        includePending === true ? { kind: "assignment-winners-v2", ...result } : result.winners,
      );
    });
  }

  override async alarm(): Promise<void> {
    await this.exclusive(async () => {
      const writer = this.writer();
      // A terminated alarm invocation must leave both kinds of work scheduled.
      await this.ctx.storage.setAlarm(Date.now() + FIRST_EXPOSURE_RETRY_MS);
      const ready = await assignmentSnapshotReady(this.env).catch((cause: unknown) => {
        console.error("assignment_snapshot_read_failed", {
          error: cause instanceof Error ? cause.name : "UnknownError",
        });
        return false;
      });
      const canProject = ready || (await writer.hasPrivacyFence());
      if (ready) await this.retryFirstExposure(writer);
      if (canProject) await this.retryProjection(writer);
      await this.scheduleNext(writer, ready, canProject);
    });
  }

  private async retryProjection(writer: AssignmentStoreWriter): Promise<void> {
    try {
      await writer.flushProjection();
    } catch (cause) {
      console.error("assignment_projection_retry_failed", {
        error: cause instanceof Error ? cause.name : "UnknownError",
      });
    }
  }

  private async scheduleNext(
    writer: AssignmentStoreWriter,
    ready: boolean,
    canProject: boolean,
  ): Promise<void> {
    const pending = await writer.nextPendingExperiment();
    const projection = await writer.nextProjection();
    const retryAt = Date.now() + UNREADY_SNAPSHOT_RETRY_MS;
    const due = Math.min(
      Math.max(pending?.retryAt ?? Infinity, ready ? 0 : retryAt),
      Math.max(projection ?? Infinity, canProject ? 0 : retryAt),
    );
    if (due === Infinity) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(due, Date.now() + 100));
  }

  private async retryFirstExposure(writer: AssignmentStoreWriter): Promise<void> {
    const pending = await writer.nextPendingExperiment();
    if (pending === undefined || pending.retryAt > Date.now()) return;
    try {
      await this.complete(pending.id);
    } catch (cause) {
      console.error("first_exposure_delivery_retry_failed", {
        experimentId: pending.id,
        error: cause instanceof Error ? cause.name : "UnknownError",
      });
      await writer.deferFirstExposure(pending.id, Date.now());
    }
  }

  private async post(path: string, request: Request): Promise<Response> {
    if (path === "/import-legacy") return this.importLegacy(request);
    if (path === "/reserve") return this.reserve(request);
    if (path === "/deliver") return this.deliver(request);
    if (path === "/put") {
      const input = parseHashedAssignmentPut(await request.json());
      const result = await this.writer().put(input);
      return Response.json(result);
    }
    if (path !== "/delete" && path !== "/reset-app") {
      return Response.json({ error: "not found" }, { status: 404 });
    }
    return this.delete(path, (await request.json()) as Record<string, unknown>);
  }

  private async importLegacy(request: Request): Promise<Response> {
    if (!assignmentSnapshotPreparing(this.env)) return new Response(null, { status: 404 });
    const { assignments, ...identity } = parseLegacyAssignmentEntity(await request.json());
    if (this.ctx.id.name !== assignmentWriterName(identity)) {
      return new Response(null, { status: 400 });
    }
    return Response.json(
      await this.exclusive(() => this.writer().importLegacy(identity, assignments)),
    );
  }

  private async reserve(request: Request): Promise<Response> {
    const input = parseFirstExposureInput(await request.json());
    const assignment = firstExposureAssignment(input);
    const receipt = await firstExposureReceipt(input.delivery);
    return Response.json(
      await this.exclusive(() =>
        this.writer().reserve(assignment, receipt, input.delivery, () =>
          armAssignmentAlarm(this.ctx.storage, Date.now() + FIRST_EXPOSURE_RETRY_MS),
        ),
      ),
    );
  }

  private async deliver(request: Request): Promise<Response> {
    const { experimentId, receipt } = (await request.json()) as Record<string, unknown>;
    if (typeof experimentId !== "string" || typeof receipt !== "string") {
      return Response.json({ error: "Experiment and receipt are required" }, { status: 400 });
    }
    return this.exclusive(async () => {
      try {
        return Response.json(await this.complete(experimentId, receipt));
      } catch (cause) {
        console.error("first_exposure_delivery_failed", {
          experimentId,
          error: cause instanceof Error ? cause.name : "UnknownError",
        });
        return Response.json({ error: "First Exposure delivery is pending" }, { status: 503 });
      }
    });
  }

  private complete(experimentId: string, receipt?: string) {
    return this.writer().complete(
      experimentId,
      (delivery) => this.sendFirstExposure(delivery),
      (appId) => this.assertAppWritable(appId),
      receipt,
    );
  }

  private async assertAppWritable(appId: string): Promise<void> {
    if ((await this.env.ASSIGNMENTS_KV.get(appHoldoverWriteSuppressKey(appId))) !== null) {
      throw new Error("App first Exposure delivery is suppressed");
    }
  }

  private async sendFirstExposure({
    exposure,
    queueSourceAt,
  }: FirstExposureDelivery): Promise<void> {
    const binding = this.env.EVENT_INGEST;
    if (binding === undefined && this.env.EVENT_INGEST_URL === undefined) {
      throw new Error("Event Ingest binding is unavailable");
    }
    const options = {
      endpoint: this.env.EVENT_INGEST_URL,
      token: this.env.SPLITCH_EVENT_INGEST_TOKEN,
      reservedExposure: true,
      fetcher: (url: RequestInfo | URL, init?: RequestInit) => {
        const timed = { ...init, signal: AbortSignal.timeout(5_000) };
        return binding ? binding.fetch(url, timed) : fetch(url, timed);
      },
    };
    if (queueSourceAt !== undefined) {
      await makeShardedExposureSink({
        ...this.env,
        EVENT_INGEST: { fetch: options.fetcher },
      }).write(exposure, queueSourceAt);
      return;
    }
    await makeHttpExposureIngestSink(options).write(exposure);
  }

  private async delete(path: string, body: Record<string, unknown>): Promise<Response> {
    const identity = assignmentIdentity(body);
    if (identity === null) {
      return Response.json({ error: "Assignment identity is required" }, { status: 400 });
    }
    if (path === "/reset-app") {
      const proof = await this.exclusive(() =>
        this.writer().resetApp(identity, requireDestroyedIdentityVersions(body.destroyedVersions)),
      );
      return Response.json({ deleted: true, ...proof });
    }
    if (typeof body.deleteBeforeTsMs !== "number" || !Number.isFinite(body.deleteBeforeTsMs)) {
      return Response.json({ error: "deleteBeforeTsMs is required" }, { status: 400 });
    }
    const proof = await this.exclusive(() =>
      this.writer().deleteEntity(identity, body.deleteBeforeTsMs as number),
    );
    return Response.json({ deleted: true, proof });
  }

  private writer(): AssignmentStoreWriter {
    return new AssignmentStoreWriter(
      this.ctx.storage,
      this.env.ASSIGNMENTS_KV,
      (run) => this.exclusive(run),
      undefined,
      () => requireAssignmentSnapshot(this.env),
    );
  }

  private async exclusive<T>(run: () => Promise<T>): Promise<T> {
    // A request error should release the gate without resetting the whole Entity.
    const outcome = await this.ctx.blockConcurrencyWhile(async () => {
      try {
        return { ok: true as const, value: await run() };
      } catch (error) {
        return { ok: false as const, error };
      }
    });
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }
}

function assignmentIdentity(body: Record<string, unknown>): {
  appId: string;
  idType: string;
  targetingKeyHash: string;
} | null {
  return typeof body.appId === "string" &&
    typeof body.idType === "string" &&
    typeof body.targetingKeyHash === "string"
    ? { appId: body.appId, idType: body.idType, targetingKeyHash: body.targetingKeyHash }
    : null;
}
