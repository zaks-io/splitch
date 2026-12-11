import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Machine-global advisory lock for machine-global singletons (e.g. the
// tinybird-local docker container: one name, one port set per machine).
// Concurrent agent sessions in different worktrees run the same checks and
// destroy each other's singleton mid-run without this. The path is fixed
// under /tmp on purpose: every session must agree on the rendezvous point,
// and per-process TMPDIR overrides would break that. Only cooperating
// callers are serialized; a process that touches the singleton without
// taking the lock can still interfere.
//
// Admission is FIFO: each waiter files a ticket in `<name>.queue/` and only
// the oldest live ticket may race for the `<name>.lock` mutex. Without the
// queue every waiter polls the mutex independently, so a waiter can lose every
// handoff and starve while ownership rotates among other worktrees (SPL-829).
// The mutex itself is unchanged so checkouts that predate the queue still
// serialize against it.
//
// The timeout measures stalled progress, not total wait: it restarts whenever
// the lock changes hands or a ticket ahead of ours leaves the queue. A long
// fair queue therefore waits its turn, while a wedged holder still fails.

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_POLL_MS = 2_000;
const DEFAULT_ROOT = "/tmp";

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

function errorCode(error) {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

function readPid(path) {
  // Mid-write (empty) or mid-release (missing); callers treat NaN as alive.
  try {
    const pid = Number(readFileSync(path, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

// Zero-padded so lexical order is arrival order; pid and a per-process counter
// break ties between tickets filed in the same millisecond.
let ticketSeq = 0;
function ticketName() {
  const stamp = String(Date.now()).padStart(15, "0");
  const pid = String(process.pid).padStart(10, "0");
  return `${stamp}-${pid}-${String(++ticketSeq).padStart(4, "0")}`;
}

// Written beside the queue entry and renamed in, so a ticket is never visible
// without its pid; an empty ticket from a crash would read as live forever.
// Dot-prefixed temp files are never tickets.
function writeTicket(queueDir, ticket) {
  const temp = join(queueDir, `.${ticket}.tmp`);
  writeFileSync(temp, String(process.pid));
  renameSync(temp, join(queueDir, ticket));
}

/** Live tickets in arrival order; tickets of dead processes are removed. */
function liveTickets(queueDir, name) {
  const live = [];
  const tickets = readdirSync(queueDir).filter((entry) => !entry.startsWith("."));
  for (const ticket of tickets.sort()) {
    const pid = readPid(join(queueDir, ticket));
    if (Number.isFinite(pid) && !processAlive(pid)) {
      console.log(`machine-lock: removing stale ${name} queue ticket from dead pid ${pid}`);
      rmSync(join(queueDir, ticket), { force: true });
      continue;
    }
    live.push(ticket);
  }
  return live;
}

/** Takes the mutex, or returns the live owner's pid (NaN if unreadable). */
function tryLock(lockDir, name) {
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), String(process.pid));
      return { acquired: true };
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    const ownerPid = readPid(join(lockDir, "pid"));
    if (Number.isFinite(ownerPid) && !processAlive(ownerPid)) {
      console.log(`machine-lock: removing stale ${name} lock from dead pid ${ownerPid}`);
      rmSync(lockDir, { recursive: true, force: true });
      continue;
    }
    return { acquired: false, ownerPid };
  }
}

/** Files this process's ticket at the back of the queue. */
function fileTicket(queueDir) {
  mkdirSync(queueDir, { recursive: true });
  const ticket = ticketName();
  writeTicket(queueDir, ticket);
  return { dir: queueDir, ticket, path: join(queueDir, ticket) };
}

/** Number of live tickets ahead of ours. */
function queuePosition(queue, name) {
  const ahead = liveTickets(queue.dir, name).indexOf(queue.ticket);
  if (ahead !== -1) return ahead;
  // Another waiter mistook our ticket for stale (pid reuse); refile in place.
  writeTicket(queue.dir, queue.ticket);
  return liveTickets(queue.dir, name).indexOf(queue.ticket);
}

/** One admission attempt: only the head of the queue may race for the mutex. */
function poll(lockDir, queue, name) {
  const ahead = queuePosition(queue, name);
  if (ahead !== 0) return { acquired: false, ahead, ownerPid: readPid(join(lockDir, "pid")) };
  return { ...tryLock(lockDir, name), ahead };
}

/** Expires only after `timeoutMs` with no handoff and no queue movement. */
function stallClock(timeoutMs) {
  let deadline = Date.now() + timeoutMs;
  let lastAhead = Number.POSITIVE_INFINITY;
  let lastOwner;
  return (ahead, owner) => {
    if (ahead < lastAhead || owner !== lastOwner) deadline = Date.now() + timeoutMs;
    lastAhead = ahead;
    lastOwner = owner;
    return Date.now() > deadline;
  };
}

/** Logs the wait only when it changes, so a long queue does not flood the log. */
function waitLogger(name) {
  let last = "";
  return (ownerPid, ahead) => {
    const holder = Number.isFinite(ownerPid)
      ? `is locked by pid ${ownerPid} (another run in a different session)`
      : "is changing hands";
    const position = ahead === 0 ? "next in line" : `${ahead} waiter(s) ahead in line`;
    const status = `machine-lock: ${name} ${holder}; ${position}, waiting...`;
    if (status !== last) console.log(status);
    last = status;
  };
}

/**
 * @param {string} name
 * @param {{ timeoutMs?: number; pollMs?: number; root?: string }} [options]
 * @returns {Promise<{ release: () => void }>}
 */
export async function acquireMachineLock(name, options = {}) {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, pollMs = DEFAULT_POLL_MS, root = DEFAULT_ROOT } = options;
  const lockDir = join(root, `splitch-${name}.lock`);
  const queue = fileTicket(join(root, `splitch-${name}.queue`));
  const dropTicket = () => rmSync(queue.path, { force: true });
  // A signal kill skips this; the dead-pid sweep in liveTickets covers that.
  process.on("exit", dropTicket);
  const stalled = stallClock(timeoutMs);
  const logWait = waitLogger(name);

  try {
    for (;;) {
      const attempt = poll(lockDir, queue, name);
      if (attempt.acquired) {
        return { release: () => rmSync(lockDir, { recursive: true, force: true }) };
      }
      const { ahead, ownerPid } = attempt;
      const owner = Number.isFinite(ownerPid) ? ownerPid : "none";
      if (stalled(ahead, owner)) {
        throw new Error(
          `machine-lock: timed out after ${Math.round(timeoutMs / 60000)}m without progress waiting for ${name} lock held by pid ${owner} with ${ahead} waiter(s) ahead (${lockDir})`,
        );
      }
      logWait(ownerPid, ahead);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  } finally {
    dropTicket();
    process.removeListener("exit", dropTicket);
  }
}
