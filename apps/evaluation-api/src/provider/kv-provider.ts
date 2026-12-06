import { experimentConfigKey, flagConfigKey, runConfigKey } from "@splitch/contracts";
import {
  parseExperimentConfig,
  parseFlagConfig,
  parseRunConfig,
  readKvBlob,
} from "./kv-provider-blobs";
import { type ExperimentConfig, type FlagConfig, type Provider, ProviderError } from "./provider";
import { experimentConfigFromKV, flagConfigFromKV } from "./resolve";

/** Per-Flag projections used by the in-process CLI quickstart and its fixtures. */
export interface KvReader {
  get(key: string): Promise<string | null>;
  list(options: { prefix: string; cursor?: string }): Promise<{
    keys: { name: string }[];
    list_complete?: boolean;
    cursor?: string;
  }>;
}

export class KvProvider implements Provider {
  private readonly flags = new Map<string, FlagConfig>();

  constructor(private readonly kv: KvReader) {}

  async getFlag(appId: string, environmentId: string, flagKey: string): Promise<FlagConfig> {
    const key = flagConfigKey(appId, environmentId, flagKey);
    const cached = this.flags.get(key);
    if (cached) return cached;
    const flag = await readKvBlob(
      this.kv,
      key,
      parseFlagConfig,
      `flag ${flagKey}`,
      "FLAG_NOT_FOUND",
    );
    const config = flagConfigFromKV(appId, flag);
    this.flags.set(key, config);
    return config;
  }

  async getFlags(appId: string, environmentId: string): Promise<FlagConfig[]> {
    const prefix = flagConfigKey(appId, environmentId, "");
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.kv.list({ prefix, ...(cursor === undefined ? {} : { cursor }) });
      keys.push(...page.keys.map(({ name }) => name.slice(prefix.length)));
      cursor = page.list_complete === false ? page.cursor : undefined;
      if (page.list_complete === false && !cursor) {
        throw new ProviderError(`KV list for prefix "${prefix}" is incomplete with no cursor`);
      }
    } while (cursor !== undefined);
    return Promise.all(keys.map((key) => this.getFlag(appId, environmentId, key)));
  }

  async getExperiment(
    appId: string,
    environmentId: string,
    experimentId: string,
  ): Promise<ExperimentConfig> {
    const experiment = await readKvBlob(
      this.kv,
      experimentConfigKey(appId, environmentId, experimentId),
      parseExperimentConfig,
      `experiment ${experimentId}`,
    );
    const run =
      experiment.liveRunId === null
        ? null
        : await readKvBlob(
            this.kv,
            runConfigKey(appId, environmentId, experiment.liveRunId),
            parseRunConfig,
            `run ${experiment.liveRunId}`,
          );
    return experimentConfigFromKV(appId, experiment, run);
  }

  invalidateEnvironment(appId: string, environmentId: string): void {
    const prefix = flagConfigKey(appId, environmentId, "");
    for (const key of this.flags.keys()) {
      if (key.startsWith(prefix)) this.flags.delete(key);
    }
  }
}
