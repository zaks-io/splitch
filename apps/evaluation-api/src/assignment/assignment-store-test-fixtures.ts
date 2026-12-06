import type { SaltStore } from "@splitch/privacy";
import type { AssignmentKv, AssignmentPutInput, AssignmentStoreLogger } from "./assignment-store";
import type { AssignmentWriterStorage } from "./assignment-winner-storage";
import type { AssignmentWriterNamespace } from "./kv-assignment-store";

export const RAW_TARGETING_KEY = "alice@example.com";

export const basePut: AssignmentPutInput = {
  appId: "app-A",
  experimentId: "exp-checkout",
  idType: "user",
  targetingKey: RAW_TARGETING_KEY,
  runId: "run-1",
  sourceCreatedAtMs: 1_000,
  variant: "control",
};

export class StaticSaltStore implements SaltStore {
  private readonly salts = new Map([
    ["app-A", bytes("salt-for-app-a")],
    ["app-B", bytes("salt-for-app-b")],
  ]);

  currentKeyVersion(): Promise<string> {
    return Promise.resolve("v1");
  }

  saltFor(appId: string): Promise<Uint8Array<ArrayBuffer>> {
    const salt = this.salts.get(appId);
    if (salt === undefined) {
      throw new Error(`missing salt for ${appId}`);
    }
    return Promise.resolve(salt);
  }

  retainedKeyVersions(): Promise<readonly string[]> {
    return Promise.resolve(["v1"]);
  }
}

export class RecordingKv implements AssignmentKv {
  private readonly store = new Map<string, string>();
  readonly getCalls: string[] = [];
  readonly putCalls: string[] = [];
  readonly deleteCalls: string[] = [];
  failPuts: boolean;
  failDeletes: boolean;
  failPutsRemaining: number;
  failDeletesRemaining: number;

  constructor(
    options: {
      failPuts?: boolean;
      failDeletes?: boolean;
      failPutsRemaining?: number;
      failDeletesRemaining?: number;
    } = {},
  ) {
    this.failPuts = options.failPuts ?? false;
    this.failDeletes = options.failDeletes ?? false;
    this.failPutsRemaining = options.failPutsRemaining ?? 0;
    this.failDeletesRemaining = options.failDeletesRemaining ?? 0;
  }

  putRaw(key: string, value: string): this {
    this.store.set(key, value);
    return this;
  }

  raw(key: string): string | undefined {
    return this.store.get(key);
  }

  has(key: string): boolean {
    return this.store.has(key);
  }

  get(key: string): Promise<string | null> {
    this.getCalls.push(key);
    return Promise.resolve(this.store.get(key) ?? null);
  }

  async put(key: string, value: string): Promise<void> {
    this.putCalls.push(key);
    if (this.failPuts || this.failPutsRemaining > 0) {
      if (this.failPutsRemaining > 0) this.failPutsRemaining -= 1;
      throw new Error("forced KV put failure");
    }
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.deleteCalls.push(key);
    if (this.failDeletes || this.failDeletesRemaining > 0) {
      if (this.failDeletesRemaining > 0) this.failDeletesRemaining -= 1;
      throw new Error("forced KV delete failure");
    }
    this.store.delete(key);
  }

  list(options: { prefix: string }): Promise<{ keys: { name: string }[] }> {
    const keys = [...this.store.keys()]
      .filter((name) => name.startsWith(options.prefix))
      .map((name) => ({ name }));
    return Promise.resolve({ keys });
  }
}

export class RecordingWriterNamespace implements AssignmentWriterNamespace {
  readonly names: string[] = [];
  readonly bodies: unknown[] = [];

  constructor(
    private readonly result = {
      status: "stored",
      assignment: { runId: "run-1", variant: "control" },
    },
  ) {}

  idFromName(name: string): DurableObjectId {
    this.names.push(name);
    return name as unknown as DurableObjectId;
  }

  get(): { fetch: (_input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } {
    return {
      fetch: async (_input, init) => {
        this.bodies.push(JSON.parse(String(init?.body)));
        return Response.json(this.result);
      },
    };
  }
}

export class MapStorage implements AssignmentWriterStorage {
  private readonly values = new Map<string, unknown>();
  private alarm: number | null = null;

  transaction<T>(run: (transaction: this) => Promise<T>): Promise<T> {
    return run(this);
  }

  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }

  async setAlarm(timestamp: number | Date): Promise<void> {
    this.alarm = Number(timestamp);
  }

  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }

  get<T>(key: string): Promise<T | undefined>;
  get<T>(keys: string[]): Promise<Map<string, T>>;
  async get<T>(key: string | string[]): Promise<T | undefined | Map<string, T>> {
    if (typeof key === "string") return this.values.get(key) as T | undefined;
    const rows = new Map<string, T>();
    for (const item of key) {
      if (this.values.has(item)) rows.set(item, this.values.get(item) as T);
    }
    return rows;
  }

  put<T>(key: string, value: T): Promise<void> {
    this.values.set(key, value);
    return Promise.resolve();
  }

  list<T>({ prefix }: { prefix: string }): Promise<Map<string, T>> {
    return Promise.resolve(
      new Map(
        [...this.values.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => [key, value as T]),
      ),
    );
  }

  delete(key: string): Promise<boolean> {
    return Promise.resolve(this.values.delete(key));
  }

  deleteAll(): Promise<void> {
    this.values.clear();
    return Promise.resolve();
  }
}

export class RecordingAssignmentLogger implements AssignmentStoreLogger {
  readonly errors: { message: string; detail: unknown }[] = [];

  error(message: string, detail: unknown): void {
    this.errors.push({ message, detail });
  }
}

function bytes(value: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(value) as Uint8Array<ArrayBuffer>;
}
