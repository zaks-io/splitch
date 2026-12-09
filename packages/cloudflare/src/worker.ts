import { WorkerEntrypoint } from "cloudflare:workers";
import { wrapWorkerHandler } from "@splitch/worker-runtime";
import type {
  CloudflareEvaluationContext,
  CloudflareResolutionDetails,
  CloudflareRuntimeStatus,
  CloudflareVariantValue,
} from "./public-types";
import { handleConfigurationPush } from "./push";

// biome-ignore lint/performance/noBarrelFile: Wrangler requires the Durable Object class exported from the Worker entrypoint.
export { SplitchState } from "./state";

const configurationHandler = {
  fetch(request: Request, env: Env) {
    return handleConfigurationPush(request, env);
  },
};

export default class SplitchCloudflareWorker extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Promise<Response> {
    return wrapWorkerHandler(configurationHandler).fetch(request, this.env, this.ctx);
  }

  async evaluate(
    flagKey: string,
    context: CloudflareEvaluationContext,
  ): Promise<CloudflareVariantValue> {
    return (await this.evaluateDetails(flagKey, context)).value;
  }

  evaluateDetails(
    flagKey: string,
    context: CloudflareEvaluationContext,
  ): Promise<CloudflareResolutionDetails> {
    return this.state().evaluateDetails(flagKey, context);
  }

  status(): Promise<CloudflareRuntimeStatus> {
    return this.state().status();
  }

  private state() {
    return this.env.SPLITCH_STATE.getByName(this.env.SPLITCH_INSTALLATION_ID);
  }
}

// Compile-time guard: Cloudflare's `Service<typeof Worker>` RPC wrapper collapses
// return types containing `Record<string, unknown>` to `never`.
type AssertTrue<T extends true> = T;
type RpcService = Service<typeof SplitchCloudflareWorker>;
type RpcEvaluateResult = Awaited<ReturnType<RpcService["evaluate"]>>;
type RpcDetailsResult = Awaited<ReturnType<RpcService["evaluateDetails"]>>;
type RpcStatusResult = Awaited<ReturnType<RpcService["status"]>>;
type _AssertRpcContract = [
  AssertTrue<[RpcEvaluateResult] extends [never] ? false : true>,
  AssertTrue<[RpcDetailsResult] extends [never] ? false : true>,
  AssertTrue<[RpcDetailsResult["reason"]] extends [string] ? true : false>,
  AssertTrue<[RpcStatusResult["state"]] extends ["not_ready" | "active"] ? true : false>,
];
