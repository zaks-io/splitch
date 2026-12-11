import {
  CONFIG_SNAPSHOT_LIVE_PATH,
  CONFIG_SNAPSHOT_VERSION_HEADER,
  ConfigSnapshotVersionSchema,
  type VersionedDeltaNudge,
  VersionedDeltaNudgeSchema,
} from "@splitch/contracts";

interface Scope {
  appId: string;
  environmentId: string;
}

interface ConfigStoreStub {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  readEnvironmentVersion(input: Scope): Promise<number>;
  readEnvironmentSnapshot(input: Scope & { version: number }): Promise<ArrayBuffer | null>;
  readAppIdentity?(
    appId: string,
    options?: { readonly lease: true },
  ): Promise<string | null | { readonly value: string | null; readonly expiresAt: number }>;
  putAppIdentityIfAbsent?(appId: string, value: string): Promise<string>;
}

export interface ConfigStoreNamespace {
  getByName(name: string): ConfigStoreStub;
}

export interface ConfigUpdateListener {
  onNudge(nudge: VersionedDeltaNudge): void;
  onReconnect(version: number): void;
}

export type WaitUntil = (promise: Promise<unknown>) => void;

// waitUntil ends 30 seconds after the connecting request finishes.
const PIN_WINDOW_MS = 25_000;
const POLL_INTERVAL_MS = 1_000;

interface Subscription {
  connected: boolean;
  connecting?: Promise<void>;
  pinnedAt: number;
  socket?: WebSocket;
  failures: number;
  retryAt: number;
  protocolFailure?: Error;
  poll?: Promise<number>;
  polling?: boolean;
  pollAt: number;
  listener: ConfigUpdateListener;
}

class ConfigVersionHandshakeError extends Error {}

export class DurableConfigUpdates {
  private readonly subscriptions = new Map<string, Subscription>();

  constructor(
    private readonly namespace: ConfigStoreNamespace,
    private readonly logger: Pick<Console, "error"> & Partial<Pick<Console, "info">> = console,
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {}

  async ensureSubscribed(
    appId: string,
    environmentId: string,
    listener: ConfigUpdateListener,
    waitUntil?: WaitUntil,
  ): Promise<void> {
    const key = scopeKey(appId, environmentId);
    let state = this.subscriptions.get(key);
    if (!state) {
      state = {
        connected: false,
        pinnedAt: 0,
        failures: 0,
        retryAt: 0,
        pollAt: -Infinity,
        listener,
      };
      this.subscriptions.set(key, state);
    }
    const pinAgeMs = this.now() - state.pinnedAt;
    if (state.connected && pinAgeMs < PIN_WINDOW_MS) return;
    if (!state.connecting && this.now() >= state.retryAt) {
      const scope = { appId, environmentId };
      const current = state;
      if (current.connected)
        this.logger.info?.("evaluation_config_resubscribed", { ...scope, pinAgeMs });
      this.retire(current);
      current.connecting = this.connect(scope, current, waitUntil)
        .catch((cause: unknown) => {
          if (cause instanceof ConfigVersionHandshakeError) current.protocolFailure = cause;
          current.failures++;
          const delay = Math.min(5_000, 250 * 2 ** Math.min(current.failures - 1, 5));
          current.retryAt = this.now() + delay * (0.5 + this.random() * 0.5);
          this.logger.error("evaluation_config_resubscribe_failed", { ...scope, cause });
        })
        .finally(() => {
          current.connecting = undefined;
        });
    }
    await state.connecting;
    if (state.connected) return;
    if (state.protocolFailure) throw state.protocolFailure;
    await this.confirmPolledVersion({ appId, environmentId }, state, listener);
  }

  private async confirmPolledVersion(
    scope: Scope,
    state: Subscription,
    listener: ConfigUpdateListener,
  ) {
    let version: number;
    try {
      version = await this.pollVersion(scope, state);
    } catch (cause) {
      if (state.connected) return;
      throw cause;
    }
    if (!state.connected) listener.onReconnect(version);
  }

  private pollVersion(scope: Scope, state: Subscription): Promise<number> {
    if (state.poll && (state.polling || this.now() - state.pollAt < POLL_INTERVAL_MS)) {
      return state.poll;
    }
    state.pollAt = this.now();
    state.polling = true;
    state.poll = Promise.resolve()
      .then(() => this.stub(scope).readEnvironmentVersion(scope))
      .then((version) => ConfigSnapshotVersionSchema.parse(version))
      .finally(() => {
        state.polling = false;
      });
    return state.poll;
  }

  readSnapshot(appId: string, environmentId: string, version: number) {
    return this.stub({ appId, environmentId }).readEnvironmentSnapshot({
      appId,
      environmentId,
      version,
    });
  }

  private async connect(scope: Scope, state: Subscription, waitUntil?: WaitUntil): Promise<void> {
    const response = await this.stub(scope).fetch(
      `https://config-store.internal${CONFIG_SNAPSHOT_LIVE_PATH}`,
      {
        headers: {
          upgrade: "websocket",
          "x-splitch-live-update-context": JSON.stringify({
            version: 1,
            authentication: "control-plane",
            principalId: "evaluation-api",
            ...scope,
          }),
        },
        signal: AbortSignal.timeout(2_000),
      },
    );
    const socket = response.webSocket;
    if (response.status !== 101 || !socket) {
      throw new Error(`config update subscription refused with status ${response.status}`);
    }
    const header = response.headers.get(CONFIG_SNAPSHOT_VERSION_HEADER);
    const version = ConfigSnapshotVersionSchema.safeParse(
      header !== null && /^\d+$/.test(header) ? Number(header) : undefined,
    );

    let finish: () => void = () => {};
    const closed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const disconnect = () => {
      finish();
      if (state.socket === socket) this.retire(state, false);
    };
    socket.addEventListener("message", (event) => {
      if (state.socket === socket) this.receive(state, socket, event.data);
    });
    socket.addEventListener("close", disconnect);
    socket.addEventListener("error", disconnect);
    // accept() can dispatch close synchronously.
    state.socket = socket;
    state.connected = true;
    state.pinnedAt = this.now();
    try {
      socket.accept();
      if (!version.success)
        throw new ConfigVersionHandshakeError(
          "Missing or invalid Environment version in Config Store handshake",
        );
      if (state.socket !== socket) throw new Error("Config Store socket closed during accept");
      state.listener.onReconnect(version.data);
      waitUntil?.(closed);
      state.protocolFailure = undefined;
      state.failures = 0;
      state.retryAt = 0;
      state.poll = undefined;
    } catch (cause) {
      this.retire(state);
      throw cause;
    }
  }

  private receive(state: Subscription, socket: WebSocket, raw: unknown): void {
    const parsed = parseNudge(raw);
    if (!parsed) {
      this.logger.error("evaluation_config_nudge_invalid");
      this.retire(state, false);
      socket.close(1003, "invalid config nudge");
      return;
    }
    state.listener.onNudge(parsed);
  }

  private retire(state: Subscription, close = true): void {
    const socket = state.socket;
    state.socket = undefined;
    state.connected = false;
    state.pinnedAt = 0;
    if (close && socket) {
      try {
        socket.close(1000, "subscription retired");
      } catch {
        // The previous request's socket I/O may already be canceled.
      }
    }
  }

  private stub({ appId, environmentId }: Scope): ConfigStoreStub {
    return this.namespace.getByName(`${appId}:${environmentId}`);
  }
}

function parseNudge(raw: unknown): VersionedDeltaNudge | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = VersionedDeltaNudgeSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function scopeKey(appId: string, environmentId: string): string {
  return `${appId}\u0000${environmentId}`;
}
