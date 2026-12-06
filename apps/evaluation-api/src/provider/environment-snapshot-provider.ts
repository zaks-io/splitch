import {
  configSnapshotKey,
  type EnvironmentConfigSnapshot,
  EnvironmentConfigSnapshotSchema,
} from "@splitch/contracts";
import { type DurableConfigUpdates, scopeKey, type WaitUntil } from "./config-updates";
import { type Provider, ProviderError } from "./provider";
import { experimentConfigFromKV, flagConfigFromKV } from "./resolve";

const PROPAGATION_BREACH_MS = 5_000;
const MAX_CACHED_SNAPSHOTS = 128;
const MAX_CACHED_PAYLOAD_SIZE = 40 * 1024 * 1024;

export interface PropagationBreach {
  announcedVersion: number;
  appId: string;
  elapsedMs: number;
  environmentId: string;
  servedVersion: number;
}

interface Announcement {
  version: number;
  announcedAt: number;
  observed: boolean;
}

type SnapshotProvider = Provider & Required<Pick<Provider, "getFlagInventory">>;

interface LoadedSnapshot {
  provider: SnapshotProvider;
  size: number;
}

export class EnvironmentSnapshotProvider {
  private readonly announcements = new Map<string, Announcement>();
  private readonly snapshots = new Map<string, LoadedSnapshot>();
  private readonly loading = new Map<string, Promise<SnapshotProvider>>();
  private readonly lastServed = new Map<string, number>();
  private cachedSize = 0;

  constructor(
    private readonly kv: { get(key: string): Promise<string | null> },
    private readonly updates: Pick<DurableConfigUpdates, "ensureSubscribed" | "readSnapshot">,
    private readonly now: () => number = Date.now,
  ) {}

  forRequest(
    onPropagationBreach: (breach: PropagationBreach) => void,
    waitUntil?: WaitUntil,
  ): Provider {
    const pinned = new Map<string, Promise<SnapshotProvider>>();
    const get = (appId: string, environmentId: string) => {
      const key = scopeKey(appId, environmentId);
      let snapshot = pinned.get(key);
      if (!snapshot) {
        snapshot = this.resolve(appId, environmentId, onPropagationBreach, waitUntil);
        pinned.set(key, snapshot);
      }
      return snapshot;
    };
    return {
      async getFlag(appId, environmentId, flagKey) {
        return (await get(appId, environmentId)).getFlag(appId, environmentId, flagKey);
      },
      async getFlags(appId, environmentId) {
        return (await get(appId, environmentId)).getFlags(appId, environmentId);
      },
      async getFlagInventory(appId, environmentId) {
        return (await get(appId, environmentId)).getFlagInventory(appId, environmentId);
      },
      async getExperiment(appId, environmentId, experimentId) {
        return (await get(appId, environmentId)).getExperiment(appId, environmentId, experimentId);
      },
    };
  }

  private async resolve(
    appId: string,
    environmentId: string,
    onPropagationBreach: (breach: PropagationBreach) => void,
    waitUntil?: WaitUntil,
  ): Promise<SnapshotProvider> {
    const scope = scopeKey(appId, environmentId);
    try {
      await this.updates.ensureSubscribed(
        appId,
        environmentId,
        {
          onNudge: (nudge) => this.announce(scope, nudge.environmentVersion, true),
          onReconnect: (version) => this.announce(scope, version, false),
        },
        waitUntil,
      );
    } catch (cause) {
      throw new ProviderError("Environment snapshot version is unavailable", {
        cause,
        errorCode: "SERVICE_UNAVAILABLE",
      });
    }
    return this.loadAnnounced(appId, environmentId, scope, onPropagationBreach);
  }

  private announce(scope: string, version: number, fromNudge: boolean): void {
    const prior = this.announcements.get(scope);
    if (prior && version <= prior.version) return;
    this.announcements.set(scope, {
      version,
      announcedAt: this.now(),
      observed: fromNudge || prior !== undefined,
    });
  }

  private async loadAnnounced(
    appId: string,
    environmentId: string,
    scope: string,
    onPropagationBreach: (breach: PropagationBreach) => void,
  ): Promise<SnapshotProvider> {
    const announced = this.announcements.get(scope);
    if (!announced) throw new ProviderError("Config Store did not announce an Environment version");
    try {
      const snapshot = await this.load(appId, environmentId, scope, announced.version);
      if (this.announcements.get(scope) === announced) {
        this.lastServed.set(scope, announced.version);
        return snapshot;
      }
    } catch (cause) {
      if (this.announcements.get(scope) === announced) {
        if (!announced.observed) throw cause;
        this.reportBreach(appId, environmentId, scope, announced, onPropagationBreach);
        throw new ProviderError("Environment snapshot is behind the announced version", {
          cause,
          errorCode: "SERVICE_UNAVAILABLE",
          resolutionReason: "STALE",
        });
      }
    }
    return this.loadAnnounced(appId, environmentId, scope, onPropagationBreach);
  }

  private reportBreach(
    appId: string,
    environmentId: string,
    scope: string,
    announced: Announcement,
    onPropagationBreach: (breach: PropagationBreach) => void,
  ): void {
    const elapsedMs = this.now() - announced.announcedAt;
    if (elapsedMs < PROPAGATION_BREACH_MS) return;
    onPropagationBreach({
      appId,
      environmentId,
      elapsedMs,
      announcedVersion: announced.version,
      servedVersion: this.lastServed.get(scope) ?? 0,
    });
  }

  private load(appId: string, environmentId: string, scope: string, version: number) {
    const key = `${scope}\u0000${version}`;
    const cached = this.snapshots.get(key);
    if (cached) {
      this.snapshots.delete(key);
      this.snapshots.set(key, cached);
      return Promise.resolve(cached.provider);
    }
    let pending = this.loading.get(key);
    if (!pending) {
      pending = this.read(appId, environmentId, version)
        .then((snapshot) => {
          // A superseded in-flight read must not repopulate the cache.
          if (this.announcements.get(scope)?.version === version) {
            this.cache(scope, key, snapshot);
          }
          return snapshot.provider;
        })
        .finally(() => this.loading.delete(key));
      this.loading.set(key, pending);
    }
    return pending;
  }

  private cache(scope: string, key: string, snapshot: LoadedSnapshot): void {
    const prior = [...this.snapshots.keys()].filter((item) => item.startsWith(`${scope}\u0000`));
    for (const expired of prior.slice(0, -1)) this.evict(expired);
    this.snapshots.set(key, snapshot);
    this.cachedSize += snapshot.size;
    for (const oldest of this.snapshots.keys()) {
      if (this.snapshots.size <= MAX_CACHED_SNAPSHOTS && this.cachedSize <= MAX_CACHED_PAYLOAD_SIZE)
        break;
      this.evict(oldest);
    }
  }

  private async read(
    appId: string,
    environmentId: string,
    version: number,
  ): Promise<LoadedSnapshot> {
    let payload: string | null;
    try {
      payload = await this.kv.get(configSnapshotKey(appId, environmentId, version));
      if (payload === null) {
        const bytes = await this.updates.readSnapshot(appId, environmentId, version);
        payload = bytes === null ? null : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      }
    } catch (cause) {
      throw new ProviderError("Environment snapshot read failed", {
        cause,
        errorCode: "SERVICE_UNAVAILABLE",
      });
    }
    if (payload === null) {
      throw new ProviderError("Environment snapshot is unavailable", {
        errorCode: "SERVICE_UNAVAILABLE",
      });
    }
    let snapshot: EnvironmentConfigSnapshot;
    try {
      snapshot = EnvironmentConfigSnapshotSchema.parse(JSON.parse(payload));
    } catch (cause) {
      throw new ProviderError("Environment snapshot has invalid configuration", { cause });
    }
    if (
      snapshot.appId !== appId ||
      snapshot.environmentId !== environmentId ||
      snapshot.environmentVersion !== version
    ) {
      throw new ProviderError("Environment snapshot does not match the requested scope or version");
    }
    return { provider: indexSnapshot(snapshot), size: payload.length * 2 };
  }

  private evict(key: string): void {
    const snapshot = this.snapshots.get(key);
    if (!snapshot) return;
    this.cachedSize -= snapshot.size;
    this.snapshots.delete(key);
  }
}

function indexSnapshot(snapshot: EnvironmentConfigSnapshot): SnapshotProvider {
  const { appId, environmentId } = snapshot;
  const flags = indexBy(snapshot.flags, (flag) => flag.key, environmentId);
  const inventory = Array.from(flags.values(), ({ key, experimentId }) => ({
    flagKey: key,
    experimentId,
  }));
  const experiments = indexBy(snapshot.experiments, (experiment) => experiment.id, environmentId);
  const runs = indexBy(snapshot.runs, (run) => run.id);
  return {
    async getFlag(_appId, _environmentId, key) {
      const flag = flags.get(key);
      if (!flag) {
        throw new ProviderError(`Flag "${key}" is absent from the Environment snapshot`, {
          errorCode: "FLAG_NOT_FOUND",
        });
      }
      return flagConfigFromKV(appId, flag);
    },
    async getFlags() {
      return Array.from(flags.values(), (flag) => flagConfigFromKV(appId, flag));
    },
    async getFlagInventory() {
      return inventory;
    },
    async getExperiment(_appId, _environmentId, id) {
      const experiment = experiments.get(id);
      if (!experiment)
        throw new ProviderError(`Experiment "${id}" is absent from the Environment snapshot`);
      const run = experiment.liveRunId === null ? null : (runs.get(experiment.liveRunId) ?? null);
      return experimentConfigFromKV(appId, experiment, run, run?.runNumber);
    },
  };
}

function indexBy<T extends object>(
  values: T[],
  keyFor: (value: T) => string,
  environmentId?: string,
): Map<string, T> {
  const indexed = new Map<string, T>();
  for (const value of values) {
    const key = keyFor(value);
    if (
      indexed.has(key) ||
      (environmentId !== undefined &&
        (!("environmentId" in value) || value.environmentId !== environmentId))
    ) {
      throw new ProviderError(`Invalid Environment snapshot entry "${key}"`);
    }
    indexed.set(key, value);
  }
  return indexed;
}
