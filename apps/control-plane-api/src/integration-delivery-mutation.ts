import type { EnvScope } from "@splitch/db";
import {
  createWorkerFaultReporter,
  serializeFault,
  workerObservabilityWithWaitUntil,
} from "@splitch/observability/worker";
import type { ControlPlaneApiEnv } from "./env";
import { wakeIntegrationDelivery } from "./integration-delivery-access";

export function integrationDeliveryWake(
  env: ControlPlaneApiEnv,
  ctx: Pick<ExecutionContext, "waitUntil">,
): (scopes: readonly EnvScope[]) => void {
  return (scopes) => {
    ctx.waitUntil(
      wakeIntegrationDelivery(env, scopes).catch((error) => {
        createWorkerFaultReporter(env, workerObservabilityWithWaitUntil("control-plane-api", ctx))(
          "integration_delivery_wake_failed",
          { scopes, fault: serializeFault(error) },
        );
        throw new Error("integration_delivery_wake_failed");
      }),
    );
  };
}
