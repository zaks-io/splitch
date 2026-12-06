import { DurableObject } from "cloudflare:workers";
import {
  authorizesLiveUpdateConnection,
  type DeltaNudge,
  type LiveUpdateAuthorizationContext,
  parseLiveUpdateConnectionContext,
} from "@splitch/contracts";
import { createRepository, envScope } from "@splitch/db";
import { serializeFault } from "@splitch/observability/worker";
import { type ConfigStoreWriter, makeConfigStore } from "./config-store";
import type { EvaluationFlagConfigRead, EvaluationFlagConfigSnapshot } from "./config-store-access";
import {
  assertConfigStoreAppIdentityTrafficAllowed,
  leaseConfigStoreAppIdentity,
  putConfigStoreAppIdentityIfAbsent,
  readConfigStoreAppIdentity,
  resetConfigStoreAppIdentity,
} from "./config-store-app-identity";
import {
  beginConfigStoreEntityPrivacy,
  type EntityPrivacyLedgerInput,
  type EntityPrivacyLedgerRecord,
  recordConfigStoreEntityDeletionSuppression,
  recordConfigStoreEntityPrivacyRequest,
} from "./config-store-app-identity-ledger";
import {
  isPanelSessionContext,
  LIVE_UPDATE_CONTEXT_HEADER,
  parseConfigStoreConnectionContext,
  parsePanelSessionContext,
} from "./config-store-live-update-context";
import { makeDurableConfigStoreProjectionJournal } from "./config-store-projection-journal";
import { buildEvaluationSnapshotFromD1 } from "./config-store-snapshot-build";
import { makeDurableSnapshotRevisionAllocator } from "./config-store-snapshot-revision";
import type { ControlPlaneApiEnv } from "./env";

export class ConfigStoreDurableObject
  extends DurableObject<ControlPlaneApiEnv>
  implements ConfigStoreWriter
{
  #configStore: ConfigStoreWriter | undefined;

  async readFlagConfigForEvaluation(
    input: EvaluationFlagConfigRead,
  ): Promise<EvaluationFlagConfigSnapshot | null> {
    const snapshot = await buildEvaluationSnapshotFromD1(
      createRepository(this.env.DB),
      envScope(input.appId, input.environmentId),
      input.flagKey,
    );
    return snapshot === null
      ? null
      : {
          flag: snapshot.flag,
          experiment: snapshot.experiment,
          run: snapshot.run,
          runNumber: snapshot.runNumber,
          version: snapshot.version,
        };
  }

  async readRunTargetingKeyType(
    appId: string,
    environmentId: string,
    experimentId: string,
    runId: string,
  ): Promise<string | null> {
    const run = await createRepository(this.env.DB).experiments.getRun(
      envScope(appId, environmentId),
      runId,
    );
    return run?.experimentId === experimentId ? run.targetingKeyType : null;
  }

  readFlagConfig(
    input: Parameters<ConfigStoreWriter["readFlagConfig"]>[0],
  ): ReturnType<ConfigStoreWriter["readFlagConfig"]> {
    return this.store().readFlagConfig(input);
  }

  readFlagConfigPurgeTarget(
    input: Parameters<ConfigStoreWriter["readFlagConfigPurgeTarget"]>[0],
  ): ReturnType<ConfigStoreWriter["readFlagConfigPurgeTarget"]> {
    return this.store().readFlagConfigPurgeTarget(input);
  }

  repairFlagConfigSnapshot(
    input: Parameters<ConfigStoreWriter["repairFlagConfigSnapshot"]>[0],
  ): ReturnType<ConfigStoreWriter["repairFlagConfigSnapshot"]> {
    return this.store().repairFlagConfigSnapshot(input);
  }

  writeFlagConfig(
    input: Parameters<ConfigStoreWriter["writeFlagConfig"]>[0],
  ): ReturnType<ConfigStoreWriter["writeFlagConfig"]> {
    return this.store().writeFlagConfig(input);
  }

  replaceTargetingRules(
    input: Parameters<ConfigStoreWriter["replaceTargetingRules"]>[0],
  ): ReturnType<ConfigStoreWriter["replaceTargetingRules"]> {
    return this.store().replaceTargetingRules(input);
  }

  promoteFlagConfig(
    input: Parameters<ConfigStoreWriter["promoteFlagConfig"]>[0],
  ): ReturnType<ConfigStoreWriter["promoteFlagConfig"]> {
    return this.store().promoteFlagConfig(input);
  }

  previewFlagConfig(
    input: Parameters<ConfigStoreWriter["previewFlagConfig"]>[0],
  ): ReturnType<ConfigStoreWriter["previewFlagConfig"]> {
    return this.store().previewFlagConfig(input);
  }

  previewTargetingRules(
    input: Parameters<ConfigStoreWriter["previewTargetingRules"]>[0],
  ): ReturnType<ConfigStoreWriter["previewTargetingRules"]> {
    return this.store().previewTargetingRules(input);
  }

  previewPromotion(
    input: Parameters<ConfigStoreWriter["previewPromotion"]>[0],
  ): ReturnType<ConfigStoreWriter["previewPromotion"]> {
    return this.store().previewPromotion(input);
  }

  applyApprovedFlagConfig(
    input: Parameters<ConfigStoreWriter["applyApprovedFlagConfig"]>[0],
  ): ReturnType<ConfigStoreWriter["applyApprovedFlagConfig"]> {
    return this.store().applyApprovedFlagConfig(input);
  }

  syncExperimentConfig(
    input: Parameters<ConfigStoreWriter["syncExperimentConfig"]>[0],
  ): ReturnType<ConfigStoreWriter["syncExperimentConfig"]> {
    return this.store().syncExperimentConfig(input);
  }

  resyncFlagConfig(
    input: Parameters<ConfigStoreWriter["resyncFlagConfig"]>[0],
  ): ReturnType<ConfigStoreWriter["resyncFlagConfig"]> {
    return this.store().resyncFlagConfig(input);
  }

  deleteFlagConfig(
    input: Parameters<ConfigStoreWriter["deleteFlagConfig"]>[0],
  ): ReturnType<ConfigStoreWriter["deleteFlagConfig"]> {
    return this.store().deleteFlagConfig(input);
  }

  syncFlagConfig(input: Parameters<ConfigStoreWriter["syncFlagConfig"]>[0]) {
    return this.store().syncFlagConfig(input);
  }

  fenceTemporaryEnvironment(input: Parameters<ConfigStoreWriter["fenceTemporaryEnvironment"]>[0]) {
    return this.store().fenceTemporaryEnvironment(input);
  }

  teardownTemporaryEnvironment(
    input: Parameters<ConfigStoreWriter["teardownTemporaryEnvironment"]>[0],
  ) {
    return this.store().teardownTemporaryEnvironment(input);
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected WebSocket upgrade", { status: 426 });
    }

    const context = parseLiveUpdateConnectionContext(
      parseConfigStoreConnectionContext(request.headers.get(LIVE_UPDATE_CONTEXT_HEADER)),
    );
    if (!context || !(await this.isAuthorized(context))) {
      return new Response("live update authorization required", { status: 403 });
    }
    if ((await this.ctx.storage.get<boolean>(LIVE_UPDATES_AVAILABLE_KEY)) === false) {
      return new Response("live updates unavailable", { status: 503 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.serializeAttachment(context);
    this.ctx.acceptWebSocket(server);
    await this.rescheduleExpiryAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(socket: WebSocket): Promise<void> {
    await this.revalidate(socket);
  }

  override webSocketClose(): Promise<void> {
    return this.rescheduleExpiryAlarm();
  }

  override webSocketError(): void {}

  override async alarm(): Promise<void> {
    await Promise.all(this.ctx.getWebSockets().map((socket) => this.revalidate(socket)));
    await this.rescheduleExpiryAlarm();
  }

  async setLiveUpdatesAvailable(available: boolean): Promise<void> {
    await this.ctx.storage.put(LIVE_UPDATES_AVAILABLE_KEY, available);
    if (available) return;
    for (const socket of this.ctx.getWebSockets()) {
      socket.close(SERVICE_RESTART_CLOSE_CODE, "live update server unavailable");
    }
  }

  /**
   * Serialized first provision of one App identity record. Evaluation and Event
   * Ingest call this on `app-identity:${appId}` so both planes share one winner.
   */
  readAppIdentity(
    appId: string,
    options?: { readonly lease: true; readonly runSnapshotRetry?: boolean },
  ): Promise<string | null | { readonly value: string | null; readonly expiresAt: number }> {
    return options?.lease === true
      ? leaseConfigStoreAppIdentity(this.ctx, appId, options.runSnapshotRetry)
      : readConfigStoreAppIdentity(this.ctx, appId);
  }

  async putAppIdentityIfAbsent(appId: string, value: string): Promise<string> {
    return putConfigStoreAppIdentityIfAbsent(this.ctx, this.env, appId, value);
  }

  async resetCompromisedAppIdentity(appId: string, resetId: string): Promise<string> {
    return resetConfigStoreAppIdentity(this.ctx, this.env, appId, resetId);
  }

  async assertAppIdentityTrafficAllowed(appId: string): Promise<void> {
    return assertConfigStoreAppIdentityTrafficAllowed(this.ctx, this.env, appId);
  }

  async beginEntityPrivacy(appId: string): Promise<string> {
    return beginConfigStoreEntityPrivacy(this.ctx, this.env, appId);
  }

  async recordEntityDeletionSuppression(
    appId: string,
    expectedVersion: string,
    input: { idType: string; targetingKeyHashes: readonly string[]; deleteBeforeTs: string },
  ): Promise<void> {
    return recordConfigStoreEntityDeletionSuppression(
      this.ctx,
      this.env,
      appId,
      expectedVersion,
      input,
    );
  }

  async recordEntityPrivacyRequest(
    appId: string,
    expectedVersion: string,
    input: EntityPrivacyLedgerInput,
  ): Promise<EntityPrivacyLedgerRecord> {
    return recordConfigStoreEntityPrivacyRequest(this.ctx, this.env, appId, expectedVersion, input);
  }

  private store(): ConfigStoreWriter {
    this.#configStore ??= makeConfigStore({
      repo: createRepository(this.env.DB),
      kv: this.env.CONFIG_STORE,
      projectionJournal: makeDurableConfigStoreProjectionJournal(this.ctx.storage),
      broadcaster: { broadcast: (nudge) => this.broadcast(nudge) },
      nextSnapshotRevision: makeDurableSnapshotRevisionAllocator(this.ctx.storage),
      logger: console,
      clearEnvironmentState: async () => {
        for (const socket of this.ctx.getWebSockets()) {
          socket.close(AUTHORIZATION_POLICY_CLOSE_CODE, "Environment deleted");
        }
        await this.ctx.storage.deleteAll();
      },
    });
    return this.#configStore;
  }

  private broadcast(nudge: DeltaNudge): void {
    const payload = JSON.stringify(nudge);
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(payload);
      } catch (cause) {
        console.warn("config_store_live_update_send_failed", { cause: serializeFault(cause) });
      }
    }
  }

  private async revalidate(socket: WebSocket): Promise<void> {
    const context = parseLiveUpdateConnectionContext(socket.deserializeAttachment());
    if (!context || !(await this.isAuthorized(context))) {
      socket.close(AUTHORIZATION_POLICY_CLOSE_CODE, "live update authorization expired");
    }
  }

  private async isAuthorized(context: LiveUpdateAuthorizationContext): Promise<boolean> {
    if (!isPanelSessionContext(context)) return true;
    try {
      const rawSession = await this.env.SESSION_STORE.get(
        `${PANEL_SESSION_KEY_PREFIX}${context.sessionTokenHash}`,
        "text",
      );
      return authorizesLiveUpdateConnection(rawSession, context);
    } catch {
      return false;
    }
  }

  private async rescheduleExpiryAlarm(): Promise<void> {
    const expiries = this.ctx
      .getWebSockets()
      .map((socket) => parsePanelSessionContext(socket.deserializeAttachment())?.expiresAt)
      .filter((expiresAt): expiresAt is number => expiresAt !== undefined);
    const nextExpiry = Math.min(...expiries);
    if (Number.isFinite(nextExpiry)) {
      await this.ctx.storage.setAlarm(
        Math.min(nextExpiry * 1_000, Date.now() + SESSION_REVALIDATION_INTERVAL_MS),
      );
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }
}

const AUTHORIZATION_POLICY_CLOSE_CODE = 1008;

const PANEL_SESSION_KEY_PREFIX = "session:";

const SESSION_REVALIDATION_INTERVAL_MS = 60_000;
const LIVE_UPDATES_AVAILABLE_KEY = "liveUpdatesAvailable";
const SERVICE_RESTART_CLOSE_CODE = 1012;
