import assert from "node:assert/strict";
import { test } from "node:test";
import { CONFIG_READ_WINDOW_MS } from "./safe-delivery/constants.mjs";
import { getWrittenFlagConfig } from "./safe-delivery/control-plane.mjs";
import { proveStaleReviewRejected } from "./safe-delivery/rejections.mjs";

const READ_MS = 300;

/** A `flag_config_get` door that serves `versions` in order, then repeats the last one. */
function readDoor(versions) {
  const door = { clock: 0, sleeps: 0, lastReadAt: 0 };
  let reads = 0;
  door.deps = {
    accessToken: "test",
    controlPlaneBaseUrl: "https://control-plane.test",
    now: () => door.clock,
    sleep: async (ms) => {
      door.clock += ms;
      door.sleeps += 1;
    },
    fetch: async () => {
      door.lastReadAt = door.clock;
      door.clock += READ_MS;
      return Response.json({ version: versions[Math.min(reads++, versions.length - 1)] });
    },
  };
  return door;
}

const read = (deps, written) => getWrittenFlagConfig(deps, "app", "env", "flag", written);

test("a read-back waits out the previous version", async () => {
  const door = readDoor([1, 1, 2]);
  assert.deepEqual(await read(door.deps, { version: 2 }), { version: 2 });
  assert.equal(door.sleeps, 2);
});

test("a read-back that is already current does not wait", async () => {
  const door = readDoor([3]);
  assert.deepEqual(await read(door.deps, { version: 2 }), { version: 3 });
  assert.equal(door.sleeps, 0);
});

test("a read-back that never catches up starts its last read at the deadline", async () => {
  const door = readDoor([1]);
  await assert.rejects(read(door.deps, { version: 2 }), /still returned version 1/);
  assert.equal(door.lastReadAt, CONFIG_READ_WINDOW_MS);
});

test("a write that returned no version is refused", async () => {
  await assert.rejects(read(readDoor([1]).deps, {}), /no version/);
});

/**
 * A confirm-gated target whose `flag_config_get` always serves version 1, whatever is
 * committed. `staleReviewCommits` models a Review that is refused after it has written.
 */
class GatedTarget {
  version = 1;
  requests = new Map();

  constructor({ staleReviewCommits }) {
    this.staleReviewCommits = staleReviewCommits;
    this.deps = {
      accessToken: "test",
      controlPlaneBaseUrl: "https://control-plane.test",
      runId: "run",
      fetch: async (url, init) => {
        const id = url.match(/approval-requests\/([^/]+)/)?.[1];
        const input = JSON.parse(init.body ?? "{}");
        if (init.method === "GET") return Response.json(this.requests.get(id) ?? { version: 1 });
        return id ? this.review(id, input.action) : this.write(input);
      },
    };
  }

  write(input) {
    if (input.review) return Response.json({ version: ++this.version });
    const id = `apr_${this.requests.size + 1}`;
    this.requests.set(id, { id, status: "pending", diff: { current: { version: this.version } } });
    return refuse("APPROVAL_REVIEW_REQUIRED", { approvalRequestId: id });
  }

  review(id, action) {
    if (action === "decline") {
      this.requests.get(id).status = "declined";
      return Response.json({ outcome: "declined" });
    }
    if (this.staleReviewCommits) this.version += 1;
    return refuse("APPROVAL_REQUEST_STALE", {
      recommendedAction: "REFRESH_AND_REPROPOSE",
      targetVersion: "sha256:old",
      currentTargetVersion: "sha256:new",
    });
  }
}

function refuse(code, details) {
  return Response.json({ code, details }, { status: 409 });
}

const staleContext = {
  appId: "app",
  devEnvironmentId: "dev",
  prodEnvironmentId: "prod",
  flagId: "flag",
  defaultVariant: "control",
  launchVariant: "beta",
};

test("a refused Review passes while flag_config_get still serves the old version", async () => {
  const target = new GatedTarget({ staleReviewCommits: false });
  const proof = await proveStaleReviewRejected(target.deps, staleContext);
  assert.equal(proof.code, "APPROVAL_REQUEST_STALE");
  const pending = [...target.requests.values()].filter(({ status }) => status === "pending");
  assert.deepEqual(
    pending.map(({ id }) => id),
    [proof.approvalRequestId],
  );
});

test("a refused Review that still committed a change fails", async () => {
  const target = new GatedTarget({ staleReviewCommits: true });
  await assert.rejects(
    proveStaleReviewRejected(target.deps, staleContext),
    /refused write still bumped version/,
  );
});
