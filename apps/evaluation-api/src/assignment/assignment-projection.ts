import {
  type AssignmentKv,
  type AssignmentStoreValue,
  readAssignmentValue,
  serializeAssignmentValue,
} from "./assignment-store";

const PROJECTION_KEY = "projection";
const KV_WRITE_INTERVAL_MS = 1_000;
const MIN_ALARM_DELAY_MS = 100;
const PROJECTION_RETRY_MS = 5_000;

type AlarmStorage = Pick<DurableObjectStorage, "getAlarm" | "setAlarm">;

interface ProjectionStorage extends AlarmStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}

interface ProjectionState {
  readonly key: string;
  readonly version: number;
  readonly published: number;
  readonly notBefore: number;
}

export interface AssignmentProjectionValue {
  readonly winners: AssignmentStoreValue;
  readonly fenced: boolean;
}

export async function armAssignmentAlarm(storage: AlarmStorage, due: number): Promise<void> {
  const alarm = await storage.getAlarm();
  const next = Math.max(due, Date.now() + MIN_ALARM_DELAY_MS);
  if (alarm === null || alarm > next) await storage.setAlarm(next);
}

/** Called under the Entity writer's gate. The alarm owns any unpublished version. */
export class AssignmentProjection {
  constructor(
    private readonly storage: ProjectionStorage,
    private readonly kv: AssignmentKv,
  ) {}

  async markDirty(key: string): Promise<number> {
    const current = await this.state();
    if (current !== undefined && current.key !== key) {
      throw new Error("assignment-store: projection key does not match Entity writer");
    }
    const version = (current?.version ?? 0) + 1;
    const notBefore = current?.notBefore ?? 0;
    // Arm before the dirty marker and its winner can commit. An orphaned alarm is harmless.
    await armAssignmentAlarm(this.storage, notBefore);
    await this.storage.put<ProjectionState>(PROJECTION_KEY, {
      key,
      version,
      published: current?.published ?? 0,
      notBefore,
    });
    return version;
  }

  async next(): Promise<number | undefined> {
    const state = await this.state();
    return state && state.version > state.published ? state.notBefore : undefined;
  }

  /**
   * Returns the earliest next attempt if this version still needs to publish.
   * Read the winners under the same gate as the write so a privacy purge can
   * never be followed by an in-flight write of its old value.
   */
  async flush(
    read: () => Promise<AssignmentProjectionValue>,
    version?: number,
  ): Promise<number | undefined> {
    const state = await this.state();
    if (state === undefined || (version ?? state.version) <= state.published) return;
    if (state.notBefore > Date.now()) return state.notBefore;

    try {
      await this.publish(state, await read());
    } catch (cause) {
      const retryAt = Date.now() + KV_WRITE_INTERVAL_MS;
      await this.storage.put<ProjectionState>(PROJECTION_KEY, { ...state, notBefore: retryAt });
      await armAssignmentAlarm(this.storage, retryAt);
      throw cause;
    }
    return undefined;
  }

  private async publish(
    state: ProjectionState,
    { winners, fenced }: AssignmentProjectionValue,
  ): Promise<void> {
    // KV-only winners from the retired writer remain visible until a privacy cutoff.
    const previous = fenced ? {} : await readAssignmentValue(this.kv, state.key);
    const next = { ...previous, ...winners };
    let notBefore = state.notBefore;
    if (fenced || !sameAssignments(previous, next)) {
      // Persist the rate limit before I/O. A retry after a lost acknowledgment uses this slot.
      await armAssignmentAlarm(this.storage, Date.now() + PROJECTION_RETRY_MS);
      await this.storage.put<ProjectionState>(PROJECTION_KEY, {
        ...state,
        notBefore: Date.now() + KV_WRITE_INTERVAL_MS,
      });
      if (Object.keys(next).length === 0) {
        if (!this.kv.delete)
          throw new Error("assignment-store: Assignment KV delete is unavailable");
        await this.kv.delete(state.key);
      } else {
        await this.kv.put(state.key, serializeAssignmentValue(next));
      }
      notBefore = Date.now() + KV_WRITE_INTERVAL_MS;
    }
    await this.storage.put<ProjectionState>(PROJECTION_KEY, {
      ...state,
      published: state.version,
      notBefore,
    });
  }

  private state(): Promise<ProjectionState | undefined> {
    return this.storage.get<ProjectionState>(PROJECTION_KEY);
  }
}

function sameAssignments(previous: AssignmentStoreValue, next: AssignmentStoreValue): boolean {
  const entries = Object.entries(next);
  return (
    Object.keys(previous).length === entries.length &&
    entries.every(
      ([id, value]) =>
        previous[id]?.runId === value.runId && previous[id]?.variant === value.variant,
    )
  );
}
