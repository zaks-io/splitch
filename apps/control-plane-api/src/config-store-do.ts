import { DurableObject } from "cloudflare:workers";
import { ConfigSnapshotVersionSchema, type DeltaNudge } from "@splitch/contracts";
import { appScope, createRepository, envScope } from "@splitch/db";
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
import { EnvironmentSnapshots } from "./config-store-environment-snapshot";
import type { EnvironmentSnapshotScope } from "./config-store-environment-snapshot-rpc";
import { ConfigStoreLiveUpdates } from "./config-store-live-updates";
import { makeConfigStoreMutationQueue } from "./config-store-mutation-queue";
import { makeDurableConfigStoreProjectionJournal } from "./config-store-projection-journal";
import { buildEvaluationSnapshotFromD1 } from "./config-store-snapshot-build";
import { makeDurableSnapshotRevisionAllocator } from "./config-store-snapshot-revision";
import type { ControlPlaneApiEnv } from "./env";
import { integrationDeliveryWake } from "./integration-delivery-mutation";

export class ConfigStoreDurableObject
  extends DurableObject<ControlPlaneApiEnv>
  implements ConfigStoreWriter
{
  #configStore: ConfigStoreWriter | undefined;
  #environmentSnapshots: EnvironmentSnapshots | undefined;
  readonly #mutations = makeConfigStoreMutationQueue();
  readonly #liveUpdates = new ConfigStoreLiveUpdates(
    this.ctx,
    this.env,
    this.#mutations,
    (scope) => this.#matchesSnapshotScope(scope),
    (scope) => this.#snapshots().version(scope),
  );

  readEnvironmentVersion(input: EnvironmentSnapshotScope): Promise<number> {
    this.#assertSnapshotScope(input);
    return this.#mutations.run(() => this.#snapshots().version(input));
  }

  readEnvironmentSnapshot(input: EnvironmentSnapshotScope & { version: number }) {
    if (!this.#matchesSnapshotScope(input)) return Promise.resolve(null);
    const version = ConfigSnapshotVersionSchema.parse(input.version);
    return this.#mutations.run(() => this.#snapshots().read(input, version));
  }

  purgeDeletedEnvironmentSnapshot(scope: EnvironmentSnapshotScope): Promise<boolean> {
    this.#assertSnapshotScope(scope);
    return this.#mutations.run(async () => {
      const repo = createRepository(this.env.DB);
      if (await repo.identity.getEnvironment(appScope(scope.appId), scope.environmentId)) {
        throw new Error("config-store: refusing to purge an existing Environment");
      }
      this.#liveUpdates.closeForDeletedEnvironment();
      const complete = await this.#snapshots().teardown();
      await this.ctx.storage.deleteAlarm();
      return complete;
    });
  }

  async purgeEnvironmentSnapshotForIdentityReset(
    scope: EnvironmentSnapshotScope & { resetId: string },
  ) {
    this.#assertSnapshotScope(scope);
    await this.#mutations.run(async () => {
      this.#liveUpdates.retireEvaluationSubscriptions();
      await this.#snapshots().purgeForIdentityReset(scope.resetId);
    });
  }

  async releaseEnvironmentSnapshotAfterIdentityReset(
    scope: EnvironmentSnapshotScope & { resetId: string },
  ) {
    this.#assertSnapshotScope(scope);
    await this.#mutations.run(async () =>
      this.#snapshots().releaseAfterIdentityReset(scope.resetId),
    );
  }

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

  override fetch(request: Request): Promise<Response> {
    return this.#liveUpdates.fetch(request);
  }

  override webSocketMessage(socket: WebSocket): Promise<void> {
    return this.#liveUpdates.revalidate(socket);
  }

  override webSocketClose(): void {}

  override webSocketError(): void {}

  override async alarm(): Promise<void> {
    await this.#mutations.run(async () => {
      await this.#liveUpdates.revalidatePanelSessions();
      await this.#snapshots().maintain();
    });
  }

  setLiveUpdatesAvailable(available: boolean): Promise<void> {
    return this.#liveUpdates.setAvailable(available);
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
      repo: createRepository(this.env.DB, integrationDeliveryWake(this.env, this.ctx)),
      kv: this.env.CONFIG_STORE,
      projectionJournal: makeDurableConfigStoreProjectionJournal(this.ctx.storage),
      broadcaster: { broadcast: (nudge) => this.#liveUpdates.broadcast(nudge) },
      snapshotMutations: this.#mutations,
      prepareEnvironmentSnapshot: (scope) => this.#snapshots().invalidate(scope),
      publishEnvironmentSnapshot: (scope, nudge) => this.#publishEnvironmentSnapshot(scope, nudge),
      reconcileSnapshotRefusal: (scope) => this.#snapshots().discardUnchanged(scope),
      nextSnapshotRevision: makeDurableSnapshotRevisionAllocator(this.ctx.storage),
      logger: console,
      clearEnvironmentState: async () => {
        this.#liveUpdates.closeForDeletedEnvironment();
        if (!(await this.#snapshots().teardown()))
          throw new Error("config-store: more Environment snapshots remain to purge");
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
        this.#environmentSnapshots = undefined;
      },
    });
    return this.#configStore;
  }

  async #publishEnvironmentSnapshot(scope: EnvironmentSnapshotScope, nudge: DeltaNudge) {
    this.#assertSnapshotScope(scope);
    const environmentVersion = await this.#snapshots().publish(scope);
    this.#liveUpdates.broadcastVersioned({ ...nudge, environmentVersion });
  }

  #snapshots(): EnvironmentSnapshots {
    this.#environmentSnapshots ??= new EnvironmentSnapshots(
      this.ctx.storage,
      this.env.CONFIG_STORE,
      createRepository(this.env.DB),
      (scope, version) =>
        this.#liveUpdates.broadcastVersioned({
          type: "config.changed",
          entity: "environment",
          id: scope.environmentId,
          version,
          environmentVersion: version,
        }),
      () => this.#liveUpdates.retireEvaluationSubscriptions(),
    );
    return this.#environmentSnapshots;
  }

  #assertSnapshotScope(scope: EnvironmentSnapshotScope): void {
    if (!this.#matchesSnapshotScope(scope)) {
      throw new Error("config-store: request addressed to the wrong Environment");
    }
  }

  #matchesSnapshotScope(scope: EnvironmentSnapshotScope): boolean {
    const namespace = this.env.CONFIG_STORE_WRITER as unknown as DurableObjectNamespace;
    return this.ctx.id.equals(namespace.idFromName(`${scope.appId}:${scope.environmentId}`));
  }
}
