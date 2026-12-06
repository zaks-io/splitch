import type { EvaluationApiEnv } from "../env";
import { observedKvReads } from "../kv-read-spans";
import { DurableConfigUpdates, type WaitUntil } from "./config-updates";
import {
  EnvironmentSnapshotProvider,
  type PropagationBreach,
} from "./environment-snapshot-provider";
import type { Provider } from "./provider";

const providers = new WeakMap<KVNamespace, EnvironmentSnapshotProvider>();

export function runtimeProvider(
  env: EvaluationApiEnv,
  onPropagationBreach: (breach: PropagationBreach) => void,
  tracing: Pick<Tracing, "enterSpan">,
  waitUntil?: WaitUntil,
): Provider {
  let provider = providers.get(env.CONFIG_STORE);
  if (!provider) {
    if (env.CONFIG_STORE_WRITER === undefined) {
      throw new Error("evaluation-api: CONFIG_STORE_WRITER is required");
    }
    provider = new EnvironmentSnapshotProvider(
      observedKvReads(env.CONFIG_STORE, tracing, "configuration"),
      new DurableConfigUpdates(env.CONFIG_STORE_WRITER),
    );
    providers.set(env.CONFIG_STORE, provider);
  }
  return provider.forRequest(onPropagationBreach, waitUntil);
}
