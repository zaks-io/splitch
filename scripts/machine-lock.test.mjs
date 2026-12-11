import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { acquireMachineLock } from "./machine-lock.mjs";

const NAME = "test-singleton";

function sandbox(context) {
  const root = mkdtempSync(join(tmpdir(), "machine-lock-test-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    lockDir: join(root, `splitch-${NAME}.lock`),
    queueDir: join(root, `splitch-${NAME}.queue`),
  };
}

function holdLock(lockDir, pid = process.pid) {
  mkdirSync(lockDir);
  writeFileSync(join(lockDir, "pid"), String(pid));
}

function deadPid() {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
    encoding: "utf8",
  });
  return Number(child.stdout);
}

test("waiters are admitted in arrival order, not by who polls first", async (context) => {
  const { root, lockDir, queueDir } = sandbox(context);
  holdLock(lockDir);
  const order = [];
  const waiters = [];
  // The earliest waiter polls slowest, so it would lose every race without the queue.
  for (const [label, pollMs] of [
    ["first", 40],
    ["second", 2],
    ["third", 2],
  ]) {
    waiters.push(
      acquireMachineLock(NAME, { root, pollMs }).then(async (lock) => {
        order.push(label);
        await sleep(20);
        lock.release();
      }),
    );
    await sleep(15);
  }
  rmSync(lockDir, { recursive: true });
  await Promise.all(waiters);

  assert.deepEqual(order, ["first", "second", "third"]);
  assert.equal(existsSync(lockDir), false);
  assert.deepEqual(readdirSync(queueDir), []);
});

test("a ticket left by a dead process does not block the queue", async (context) => {
  const { root, queueDir } = sandbox(context);
  mkdirSync(queueDir);
  writeFileSync(join(queueDir, `${"0".repeat(15)}-stale`), String(deadPid()));

  const lock = await acquireMachineLock(NAME, { root, pollMs: 5, timeoutMs: 1_000 });
  lock.release();
  assert.deepEqual(readdirSync(queueDir), []);
});

test("a holder that makes no progress still times out and withdraws the ticket", async (context) => {
  const { root, lockDir, queueDir } = sandbox(context);
  holdLock(lockDir);

  await assert.rejects(
    acquireMachineLock(NAME, { root, pollMs: 5, timeoutMs: 50 }),
    /timed out .* without progress .* held by pid \d+ with 0 waiter\(s\) ahead/,
  );
  assert.deepEqual(readdirSync(queueDir), []);
});

test("queue movement restarts the timeout so a fair wait outlasts it", async (context) => {
  const { root, lockDir, queueDir } = sandbox(context);
  holdLock(lockDir);
  mkdirSync(queueDir);
  const ahead = join(queueDir, `${"0".repeat(15)}-ahead`);
  writeFileSync(ahead, String(process.pid));

  // 1s margins on every edge: the ticket leaves at 2s (first deadline 3s) and
  // the lock frees at 4s, past the first deadline and before the restarted 5s.
  const started = Date.now();
  const waiting = acquireMachineLock(NAME, { root, pollMs: 5, timeoutMs: 3_000 });
  await sleep(2_000);
  rmSync(ahead);
  await sleep(2_000);
  rmSync(lockDir, { recursive: true });

  const lock = await waiting;
  assert.ok(Date.now() - started >= 4_000, "waited past the original timeout");
  lock.release();
});

test("an unfinished ticket write is invisible to the queue", async (context) => {
  const { root, queueDir } = sandbox(context);
  mkdirSync(queueDir);
  writeFileSync(join(queueDir, `.${"0".repeat(15)}-crashed.tmp`), "");

  const lock = await acquireMachineLock(NAME, { root, pollMs: 5, timeoutMs: 200 });
  lock.release();
});
