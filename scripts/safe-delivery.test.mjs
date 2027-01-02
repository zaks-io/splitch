import assert from "node:assert/strict";
import { test } from "node:test";
import { CONFIG_READ_WINDOW_MS } from "./safe-delivery/constants.mjs";
import { getWrittenFlagConfig } from "./safe-delivery/control-plane.mjs";

/** A `flag_config_get` door that serves `versions` in order, then repeats the last one. */
function readDoor(versions) {
  const sleeps = [];
  let reads = 0;
  return {
    sleeps,
    deps: {
      accessToken: "test",
      controlPlaneBaseUrl: "https://control-plane.test",
      sleep: async (ms) => void sleeps.push(ms),
      fetch: async () =>
        Response.json({ version: versions[Math.min(reads++, versions.length - 1)] }),
    },
  };
}

const read = (deps, written) => getWrittenFlagConfig(deps, "app", "env", "flag", written);

test("a read-back waits out the previous version", async () => {
  const door = readDoor([1, 1, 2]);
  assert.deepEqual(await read(door.deps, { version: 2 }), { version: 2 });
  assert.equal(door.sleeps.length, 2);
});

test("a read-back that is already current does not wait", async () => {
  const door = readDoor([3]);
  assert.deepEqual(await read(door.deps, { version: 2 }), { version: 3 });
  assert.equal(door.sleeps.length, 0);
});

test("a read-back that never catches up fails at the end of the window", async () => {
  const door = readDoor([1]);
  await assert.rejects(read(door.deps, { version: 2 }), /still returned version 1/);
  assert.equal(
    door.sleeps.reduce((sum, ms) => sum + ms, 0),
    CONFIG_READ_WINDOW_MS,
  );
});

test("a write that returned no version is refused", async () => {
  await assert.rejects(read(readDoor([1]).deps, {}), /no version/);
});
