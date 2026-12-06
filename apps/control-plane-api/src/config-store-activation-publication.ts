import type { ActivationBindingKV } from "@splitch/contracts";
import type { EnvScope, Repository } from "@splitch/db";
import { activationBindingsForExperiment } from "./config-store-activation-bindings";
import { updateActivationConfig } from "./config-store-kv";

/** Run Start may commit while another write is already building an Environment snapshot. */
export async function publishPendingActivation(
  repo: Repository,
  kv: Pick<KVNamespace, "get" | "put" | "delete">,
  scope: EnvScope,
  version: number,
) {
  const pending = await repo.environmentSnapshotPublications.listPendingActivations(scope);
  if (pending.length === 0) return;
  if (pending.some((item) => item.version > version))
    throw new Error(
      "config-store: Run Start superseded the Environment snapshot during publication",
    );

  const bindings: ActivationBindingKV[] = [];
  for (const { experimentId } of pending) {
    const experiment = await repo.experiments.getExperiment(scope, experimentId);
    bindings.push(...(await activationBindingsForExperiment(repo, scope, experiment)));
  }
  await updateActivationConfig(
    kv,
    scope,
    pending.map((item) => item.experimentId),
    bindings,
  );
}
