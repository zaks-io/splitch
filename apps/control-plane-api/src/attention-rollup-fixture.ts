import type { RunAttentionSummary } from "@splitch/contracts";
import { appScope, createRepository, envScope, type Repository } from "@splitch/db";
import type { AuthResolver, Principal } from "@splitch/worker-runtime";
import { afterEach, beforeEach, type Mock, vi } from "vitest";
import type { RunAttentionReader } from "./attention-analysis-reader";
import { ids, NOW, seedConfigGraph, startSeededExperiment } from "./config-store-fixture-data";
import { makeTestApp as createApp } from "./test-app-fixture";
import { allowLimiter } from "./test-constants";
import type { LocalBindings } from "./test-fixtures";

export const USER_ID = "user_attention";
export const OTHER_APP_ID = "app_other_attention";
export const DEV_EXPERIMENT_ID = "exp_attention_dev";
export const QA_ENVIRONMENT_ID = "env_qa";

/**
 * The fan-out cases seed hundreds of rows, so they retain a larger timeout for
 * loaded CI runners even though D1 now comes from the in-process Workers pool.
 */
export const ATTENTION_TEST_TIMEOUT = 60_000;

let bindings: LocalBindings;

/** The App under test: two seeded Environments plus QA, one running Run in dev. */
export function setupAttentionRollupFixture(): void {
  beforeEach(async () => {
    const [{ makePoolBindings }, { resetD1Database }] = await Promise.all([
      import("./test-bindings-pool"),
      import("@splitch/db/test-d1-pool"),
    ]);
    bindings = await makePoolBindings();
    await resetD1Database(bindings.d1);
    await seedConfigGraph(bindings.d1);
    // Attention is about work in flight, so the seeded prod Experiment has to be
    // actually running here.
    await startSeededExperiment(bindings.d1);
    const repo = createRepository(bindings.d1);
    await repo.identity.createAppMembership(appScope(ids.appId), {
      userId: USER_ID,
      role: "member",
      createdAt: NOW,
    });
    await repo.identity.createOrgMembership({
      orgId: ids.orgId,
      userId: USER_ID,
      role: "member",
      createdAt: NOW,
    });
    await repo.identity.environments.insert(appScope(ids.appId), {
      id: QA_ENVIRONMENT_ID,
      appId: ids.appId,
      key: "qa",
      name: "QA",
      createdAt: NOW,
      updatedAt: NOW,
    });
    await repo.experiments.experiments.insert(envScope(ids.appId, ids.devEnvironmentId), {
      id: DEV_EXPERIMENT_ID,
      appId: ids.appId,
      environmentId: ids.devEnvironmentId,
      key: "attention-dev",
      flagId: ids.flagId,
      name: "Dev attention",
      status: "running",
      targetingKeyField: "userId",
      targetingKeyType: "user",
      metrics: "[]",
      guardrailMetrics: "[]",
      dimensions: "[]",
      liveRunId: "run_attention_dev",
      createdAt: NOW,
      updatedAt: NOW,
    });
  });

  afterEach(async () => bindings.dispose());
}

export function repository(): Repository {
  return createRepository(bindings.d1);
}

export interface EnvironmentAttentionItem {
  environmentId: string;
  state: string;
  srm: boolean;
  guardrail: boolean;
}

export function itemFor(items: EnvironmentAttentionItem[], environmentId: string) {
  const item = items.find((candidate) => candidate.environmentId === environmentId);
  if (!item) throw new Error(`rollup is missing Environment ${environmentId}`);
  return item;
}

export function harness(
  runAttention: RunAttentionReader,
  authResolver: AuthResolver,
  repo: Repository = createRepository(bindings.d1),
) {
  return createApp({ authResolver, rateLimiter: allowLimiter, repo, runAttention });
}

/**
 * Observes the two D1 reads the Environment budget governs: the planning read,
 * which must not run once a budget refuses, and the Environment read itself,
 * which must be bounded rather than materializing the whole App.
 */
export function spyOnPlanningReads(repo: Repository): {
  spied: Repository;
  listRunningExperiments: Mock<Repository["experiments"]["listRunningExperiments"]>;
  listPermanentEnvironments: Mock<Repository["identity"]["listPermanentEnvironments"]>;
} {
  const listRunningExperiments = vi.fn(
    repo.experiments.listRunningExperiments.bind(repo.experiments),
  );
  const listPermanentEnvironments = vi.fn(
    repo.identity.listPermanentEnvironments.bind(repo.identity),
  );
  const spied: Repository = {
    ...repo,
    identity: { ...repo.identity, listPermanentEnvironments },
    experiments: { ...repo.experiments, listRunningExperiments },
  };
  return { spied, listRunningExperiments, listPermanentEnvironments };
}

export function authFor(appId: string, userId: string): AuthResolver {
  return async () => ({ ok: true, principal: principal(appId, userId) });
}

function principal(appId: string, userId: string): Principal {
  return {
    kind: "control-plane-token",
    id: userId,
    scopes: [`app:${appId}:member`],
    orgId: null,
    appId,
    environmentId: null,
    authDoor: "id_jag",
  };
}

export function readySummary(
  overrides: Partial<Extract<RunAttentionSummary, { state: "ready" }>> = {},
): Extract<RunAttentionSummary, { state: "ready" }> {
  return {
    state: "ready",
    srm: false,
    guardrail: false,
    multipleAssignment: false,
    significanceReached: false,
    horizonReached: false,
    ...overrides,
  };
}
