import { envScope } from "@splitch/db";
import { requireWritableEnvironment } from "./config-store-expiry-fence";
import type { ConfigStoreRuntimeDeps } from "./config-store-types";
import { randomHex } from "./credential-cache";

export async function ensureInitialFlagConfig(
  deps: ConfigStoreRuntimeDeps,
  input: { appId: string; environmentId: string; flagId: string },
  initial: { defaultVariantId: string },
): Promise<void> {
  const now = (deps.now?.() ?? new Date()).toISOString();
  const scope = envScope(input.appId, input.environmentId);
  await requireWritableEnvironment(deps, input);
  await deps.prepareEnvironmentSnapshot?.(scope);
  await deps.repo.flags.ensureInitialFlagConfig(scope, {
    id: `flag_config_${randomHex(12)}`,
    flagId: input.flagId,
    enabled: false,
    availableVariantNames: "[]",
    defaultVariantId: initial.defaultVariantId,
    createdAt: now,
    updatedAt: now,
  });
}
