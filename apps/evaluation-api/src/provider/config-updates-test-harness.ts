import type { FlagConfigKV } from "@splitch/contracts";
import { type Mock, type MockInstance, vi } from "vitest";
import { DurableConfigUpdates, type EvaluationConfigSnapshot } from "./config-updates";
import { FakeKv } from "./fake-kv";
import { flagConfigKV } from "./fixtures";
import { KvProvider } from "./kv-provider";

/**
 * One warm isolate: a controllable clock, a Config Store that can change the
 * Flag between reads, and the KvProvider that caches it.
 */
export interface PinHarness {
  advance: (ms: number) => void;
  fetch: Mock;
  invalidateEnvironment: MockInstance<KvProvider["invalidateEnvironment"]>;
  logger: { error: Mock; info: Mock };
  provider: KvProvider;
  readFlagConfigForEvaluation: Mock;
  refuseConnects: (count: number) => void;
  sockets: FakeSocket[];
  toggleOff: () => void;
  waitUntil: Mock;
}

export function pinHarness(): PinHarness {
  let clock = 1_000;
  let enabled = true;
  let refusals = 0;
  const sockets: FakeSocket[] = [];
  const logger = { error: vi.fn(), info: vi.fn() };
  const waitUntil = vi.fn();
  const fetch = vi.fn(async () => {
    if (refusals > 0) {
      refusals -= 1;
      return refusedResponse();
    }
    const socket = fakeSocket();
    sockets.push(socket);
    return upgradeResponse(socket);
  });
  const readFlagConfigForEvaluation = vi.fn(async () =>
    snapshot(flagConfigKV({ key: "f", enabled }), enabled ? 1 : 2),
  );
  const updates = new DurableConfigUpdates(
    { getByName: () => ({ fetch, readFlagConfigForEvaluation }) },
    logger,
    () => clock,
  );
  updates.setWaitUntil(waitUntil);
  const provider = new KvProvider(new FakeKv(), { configUpdates: updates });

  return {
    advance: (ms: number) => {
      clock += ms;
    },
    fetch,
    invalidateEnvironment: vi.spyOn(provider, "invalidateEnvironment"),
    logger,
    provider,
    readFlagConfigForEvaluation,
    refuseConnects: (count: number) => {
      refusals = count;
    },
    sockets,
    toggleOff: () => {
      enabled = false;
    },
    waitUntil,
  };
}

export function snapshot(
  flag: FlagConfigKV = flagConfigKV({ key: "f" }),
  version = 1,
): EvaluationConfigSnapshot {
  return { flag, experiment: null, run: null, version };
}

export function pinnedLifetime(waitUntil: Mock, call: number): Promise<unknown> {
  const lifetime: unknown = waitUntil.mock.calls[call]?.[0];
  if (!(lifetime instanceof Promise)) throw new Error("no socket was pinned");
  return lifetime;
}

export function closeHandlers(socket: FakeSocket | undefined): (() => void)[] {
  if (socket === undefined) throw new Error("no socket was opened");
  return socket.addEventListener.mock.calls
    .filter(([event]) => event === "close")
    .map(([, handler]) => handler as () => void);
}

export interface FakeSocket {
  accept: Mock;
  addEventListener: Mock;
  close: Mock;
}

export function fakeSocket(): FakeSocket {
  return {
    addEventListener: vi.fn(),
    accept: vi.fn(),
    close: vi.fn(),
  };
}

export function upgradeResponse(socket: FakeSocket): Response {
  return { status: 101, webSocket: socket } as unknown as Response;
}

export function refusedResponse(): Response {
  return { status: 503, webSocket: null } as unknown as Response;
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}
