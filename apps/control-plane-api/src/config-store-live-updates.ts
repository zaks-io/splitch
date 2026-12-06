import {
  authorizesLiveUpdateConnection,
  CONFIG_SNAPSHOT_LIVE_PATH,
  CONFIG_SNAPSHOT_VERSION_HEADER,
  type DeltaNudge,
  type LiveUpdateAuthorizationContext,
  parseLiveUpdateConnectionContext,
  type VersionedDeltaNudge,
} from "@splitch/contracts";
import { serializeFault } from "@splitch/observability/worker";
import type { EnvironmentSnapshotScope } from "./config-store-environment-snapshot-rpc";
import {
  isPanelSessionContext,
  LIVE_UPDATE_CONTEXT_HEADER,
  parseConfigStoreConnectionContext,
  parsePanelSessionContext,
} from "./config-store-live-update-context";
import type { ConfigStoreMutationQueue } from "./config-store-mutation-queue";
import type { ControlPlaneApiEnv } from "./env";

const AUTHORIZATION_POLICY_CLOSE_CODE = 1008;
const SERVICE_RESTART_CLOSE_CODE = 1012;
const PANEL_SESSION_KEY_PREFIX = "session:";
const SESSION_REVALIDATION_INTERVAL_MS = 60_000;
const LIVE_UPDATES_AVAILABLE_KEY = "liveUpdatesAvailable";
const SNAPSHOT_SOCKET_TAG = "environment-snapshot";

export class ConfigStoreLiveUpdates {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Pick<ControlPlaneApiEnv, "SESSION_STORE">,
    private readonly mutations: ConfigStoreMutationQueue,
    private readonly matchesScope: (scope: EnvironmentSnapshotScope) => boolean,
    private readonly readVersion: (scope: EnvironmentSnapshotScope) => Promise<number>,
  ) {}

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected WebSocket upgrade", { status: 426 });
    }
    const context = parseLiveUpdateConnectionContext(
      parseConfigStoreConnectionContext(request.headers.get(LIVE_UPDATE_CONTEXT_HEADER)),
    );
    if (!context || !(await this.isAuthorized(context))) {
      return new Response("live update authorization required", { status: 403 });
    }
    const versioned = new URL(request.url).pathname === CONFIG_SNAPSHOT_LIVE_PATH;
    return this.mutations.run(async () => {
      if ((await this.ctx.storage.get<boolean>(LIVE_UPDATES_AVAILABLE_KEY)) === false) {
        return new Response("live updates unavailable", { status: 503 });
      }
      if (versioned) return this.upgradeEvaluation(context);
      if (isPanelSessionContext(context)) await this.scheduleSessionAlarm(context.expiresAt);
      return this.upgrade(context);
    });
  }

  async revalidate(socket: WebSocket): Promise<void> {
    const context = parseLiveUpdateConnectionContext(socket.deserializeAttachment());
    if (!context || !(await this.isAuthorized(context))) {
      socket.close(AUTHORIZATION_POLICY_CLOSE_CODE, "live update authorization expired");
    }
  }

  async revalidatePanelSessions(): Promise<void> {
    const panels = this.ctx.getWebSockets().flatMap((socket) => {
      const context = parsePanelSessionContext(socket.deserializeAttachment());
      return context ? [{ socket, context }] : [];
    });
    const expiries = await Promise.all(
      panels.map(async ({ socket, context }) => {
        if (await this.isAuthorized(context)) return context.expiresAt;
        socket.close(AUTHORIZATION_POLICY_CLOSE_CODE, "live update authorization expired");
        return Infinity;
      }),
    );
    const nextExpiry = Math.min(...expiries);
    if (Number.isFinite(nextExpiry)) await this.scheduleSessionAlarm(nextExpiry);
  }

  setAvailable(available: boolean): Promise<void> {
    return this.mutations.run(async () => {
      await this.ctx.storage.put(LIVE_UPDATES_AVAILABLE_KEY, available);
      if (!available) {
        this.close(
          this.ctx.getWebSockets(),
          SERVICE_RESTART_CLOSE_CODE,
          "live update server unavailable",
        );
      }
    });
  }

  broadcast(nudge: DeltaNudge): void {
    const sockets = this.ctx
      .getWebSockets()
      .filter((socket) => !this.ctx.getTags(socket).includes(SNAPSHOT_SOCKET_TAG));
    this.send(sockets, nudge);
  }

  broadcastVersioned(nudge: VersionedDeltaNudge): void {
    this.send(this.ctx.getWebSockets(SNAPSHOT_SOCKET_TAG), nudge);
  }

  retireEvaluationSubscriptions(): void {
    this.close(
      this.ctx.getWebSockets(SNAPSHOT_SOCKET_TAG),
      SERVICE_RESTART_CLOSE_CODE,
      "Reconnect for Environment snapshot version",
    );
  }

  closeForDeletedEnvironment(): void {
    this.close(this.ctx.getWebSockets(), AUTHORIZATION_POLICY_CLOSE_CODE, "Environment deleted");
  }

  private async upgradeEvaluation(context: LiveUpdateAuthorizationContext): Promise<Response> {
    if (isPanelSessionContext(context) || context.principalId !== "evaluation-api") {
      return new Response("Evaluation Worker required", { status: 403 });
    }
    if (!this.matchesScope(context)) return new Response("wrong Environment", { status: 403 });
    // The writer queue orders this attachment with publication.
    return this.upgrade(context, await this.readVersion(context));
  }

  private upgrade(context: LiveUpdateAuthorizationContext, version?: number): Response {
    const pair = new WebSocketPair();
    const server = pair[1];
    server.serializeAttachment(context);
    this.ctx.acceptWebSocket(server, version === undefined ? [] : [SNAPSHOT_SOCKET_TAG]);
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
      headers:
        version === undefined ? undefined : { [CONFIG_SNAPSHOT_VERSION_HEADER]: String(version) },
    });
  }

  private send(sockets: WebSocket[], nudge: DeltaNudge | VersionedDeltaNudge): void {
    const payload = JSON.stringify(nudge);
    for (const socket of sockets) {
      try {
        socket.send(payload);
      } catch (cause) {
        console.warn("config_store_live_update_send_failed", { cause: serializeFault(cause) });
        this.close([socket], SERVICE_RESTART_CLOSE_CODE, "live update delivery failed");
      }
    }
  }

  private close(sockets: WebSocket[], code: number, reason: string): void {
    for (const socket of sockets) {
      try {
        socket.close(code, reason);
      } catch (cause) {
        console.warn("config_store_live_update_close_failed", { cause: serializeFault(cause) });
      }
    }
  }

  private async isAuthorized(context: LiveUpdateAuthorizationContext): Promise<boolean> {
    if (!isPanelSessionContext(context)) return true;
    try {
      const rawSession = await this.env.SESSION_STORE.get(
        `${PANEL_SESSION_KEY_PREFIX}${context.sessionTokenHash}`,
        "text",
      );
      return authorizesLiveUpdateConnection(rawSession, context);
    } catch {
      return false;
    }
  }

  private async scheduleSessionAlarm(expiresAt: number): Promise<void> {
    const at = Math.min(expiresAt * 1_000, Date.now() + SESSION_REVALIDATION_INTERVAL_MS);
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > at) await this.ctx.storage.setAlarm(at);
  }
}
