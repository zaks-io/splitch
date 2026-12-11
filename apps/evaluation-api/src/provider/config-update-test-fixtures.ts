import { CONFIG_SNAPSHOT_VERSION_HEADER } from "@splitch/contracts";

export class TestSocket extends EventTarget {
  onAccept?: () => void;
  accept() {
    this.onAccept?.();
  }
  close() {
    this.dispatchEvent(new Event("close"));
  }

  nudge(version: number) {
    this.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "config.changed",
          entity: "flag",
          id: "flag-1",
          version: 1,
          environmentVersion: version,
        }),
      }),
    );
  }
}

export function upgrade(socket: TestSocket, version: string | null): Response {
  return {
    status: 101,
    webSocket: socket,
    headers: new Headers(version === null ? {} : { [CONFIG_SNAPSHOT_VERSION_HEADER]: version }),
  } as unknown as Response;
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((finished, failed) => {
    resolve = finished;
    reject = failed;
  });
  return { promise, resolve, reject };
}
