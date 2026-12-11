import { describe, expect, it, vi } from "vitest";
import { deferred, TestSocket, upgrade } from "./config-update-test-fixtures";
import { DurableConfigUpdates } from "./config-updates";

describe("DurableConfigUpdates", () => {
  it("shares one upgrade and pins its socket until close", async () => {
    const response = deferred<Response>();
    const h = harness(() => response.promise);
    const socket = new TestSocket();
    const waitUntil = vi.fn<(lifetime: Promise<unknown>) => void>();
    const subscriptions = Array.from({ length: 12 }, () => h.subscribe(waitUntil));
    response.resolve(upgrade(socket, "3"));
    await Promise.all(subscriptions);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.listener.onReconnect).toHaveBeenCalledExactlyOnceWith(3);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    socket.close();
    await expect(waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined();
  });

  it("backs off an upgrade outage and shares at most one poll per second", async () => {
    const h = harness(async () => new Response(null, { status: 503 }));
    await Promise.all(Array.from({ length: 30 }, () => h.subscribe()));
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.poll).toHaveBeenCalledTimes(1);
    h.advance(500);
    await h.subscribe();
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(h.poll).toHaveBeenCalledTimes(1);
    h.advance(500);
    await h.subscribe();
    expect(h.poll).toHaveBeenCalledTimes(2);
  });

  it("uses a recovered subscription when an older fallback poll fails", async () => {
    const h = harness(async () => new Response(null, { status: 503 }));
    const pending = deferred<number>();
    h.poll.mockReturnValueOnce(pending.promise);
    const first = h.subscribe();
    await vi.waitFor(() => expect(h.poll).toHaveBeenCalledOnce());
    h.advance(1_000);
    h.fetch.mockResolvedValueOnce(upgrade(new TestSocket(), "4"));
    await h.subscribe();
    pending.reject(new Error("poll unavailable"));
    await expect(first).resolves.toBeUndefined();
    expect(h.listener.onReconnect).toHaveBeenCalledExactlyOnceWith(4);
  });

  it.each([null, "", "-1", "1.5", "9007199254740992"])(
    "fails loud for handshake version %s",
    async (header) => {
      const h = harness(async () => upgrade(new TestSocket(), header));
      await expect(h.subscribe()).rejects.toThrow(/invalid Environment version/);
      expect(h.poll).not.toHaveBeenCalled();
    },
  );

  it.each(["close on accept", "accept throws", "onReconnect throws"])(
    "retires a failed subscription when %s",
    async (failure) => {
      const socket = new TestSocket();
      const h = harness(async () => upgrade(socket, "4"));
      if (failure === "close on accept") socket.onAccept = () => socket.close();
      if (failure === "accept throws")
        socket.onAccept = () => {
          throw new Error("accept failed");
        };
      if (failure === "onReconnect throws")
        h.listener.onReconnect.mockImplementationOnce(() => {
          throw new Error("version callback failed");
        });
      await h.subscribe();
      expect(h.poll).toHaveBeenCalledTimes(1);
      if (failure === "close on accept") {
        expect(h.listener.onReconnect).toHaveBeenCalledExactlyOnceWith(3);
      }
      h.advance(500);
      await h.subscribe();
      expect(h.fetch).toHaveBeenCalledTimes(2);
    },
  );
});

function harness(upgradeResponse: () => Promise<Response>) {
  let now = 50_000;
  const fetch = vi.fn(upgradeResponse);
  const poll = vi.fn(async () => 3);
  const listener = { onNudge: vi.fn(), onReconnect: vi.fn() };
  const updates = new DurableConfigUpdates(
    {
      getByName: () => ({
        fetch,
        readEnvironmentVersion: poll,
        readEnvironmentSnapshot: async () => null,
      }),
    },
    { error: vi.fn() },
    () => now,
    () => 1,
  );
  return {
    subscribe: (waitUntil?: (lifetime: Promise<unknown>) => void) =>
      updates.ensureSubscribed("app-A", "env-1", listener, waitUntil),
    listener,
    fetch,
    poll,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
