import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const processModule = new URL("./lib/tinybird-process.mjs", import.meta.url).href;
const workspaceModule = new URL("./lib/tinybird-local-workspace.mjs", import.meta.url).href;
const deleteProofModule = new URL("./lib/tinybird-entity-delete-proof.mjs", import.meta.url).href;
const numericProofModule = new URL("./lib/tinybird-numeric-fields-proof.mjs", import.meta.url).href;

const SYNTHETIC_JWT = ["p", "eyJsyntheticHdr", "syntheticBody", "syntheticSig"].join(".");
const USER_CANARY = "synthetic-truncated-user-canary-101";
const READ_CANARY = "synthetic-truncated-read-canary-102";
const INGEST_CANARY = "synthetic-truncated-ingest-canary-103";
const WORKSPACE_CANARY = "synthetic-workspace-canary-104";

function createFakeTb(context, source) {
  const dir = mkdtempSync(join(tmpdir(), "tinybird-redaction-boundaries-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "tb"), `#!${process.execPath}\n${source}\n`, { mode: 0o755 });
  return { dir, bin };
}

function runSnippet(bin, cwd, code) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    encoding: "utf8",
    timeout: 10_000,
  });
}

test("resolveLocalBuildWorkspace withholds tokens when tb info or endpoint ls returns truncated JSON", (context) => {
  for (const mode of ["endpoint", "info"]) {
    const { dir, bin } = createFakeTb(
      context,
      `const args = process.argv.slice(2);
if (args.includes("endpoint") && args.includes("ls")) {
  const out = ${JSON.stringify(mode)} === "endpoint"
    ? '{"pipes":[{"name":"app_audit_events","url":"http://127.0.0.1:7181/v0/pipes/app_audit_events.json?token=${READ_CANARY}"'
    : JSON.stringify({ pipes: [{ name: "app_audit_events", url: "http://127.0.0.1:7181/v0/pipes/app_audit_events.json?token=${READ_CANARY}" }] });
  process.stdout.write(out);
  process.exit(0);
}
if (args.includes("info")) {
  process.stdout.write('{"local":{"user_token":"${USER_CANARY}"');
  process.exit(0);
}
process.exit(2);`,
    );

    const result = runSnippet(
      bin,
      dir,
      `import { resolveLocalBuildWorkspace } from ${JSON.stringify(workspaceModule)};
globalThis.fetch = async () => Response.json({ id: "ws_local" });
await resolveLocalBuildWorkspace(${JSON.stringify(dir)}, "boundary");`,
    );

    assert.notEqual(result.status, 0);
    const combined = `${result.stdout}\n${result.stderr}`;
    assert.equal(combined.includes(READ_CANARY), false);
    assert.equal(combined.includes(USER_CANARY), false);
    const expected =
      mode === "endpoint"
        ? /Tinybird Local boundary endpoint listing returned invalid JSON/
        : /Tinybird Local boundary info returned invalid JSON/;
    assert.match(combined, expected);
  }
});

test("numeric_fields proof withholds tokens on truncated /v0/tokens JSON and failed /v0/events responses", (context) => {
  for (const mode of ["bad-tokens-json", "ingest-error"]) {
    const { dir, bin } = createFakeTb(
      context,
      `const args = process.argv.slice(2);
if (args.includes("endpoint") && args.includes("ls")) {
  process.stdout.write(JSON.stringify({ pipes: [{ name: "app_audit_events", url: "http://127.0.0.1:7181/v0/pipes/app_audit_events.json?token=${READ_CANARY}" }] }));
  process.exit(0);
}
if (args.includes("info")) {
  process.stdout.write(JSON.stringify({ local: { user_token: ${JSON.stringify(USER_CANARY)} } }));
  process.exit(0);
}
process.exit(2);`,
    );

    const result = runSnippet(
      bin,
      dir,
      `import { proveNumericFieldsEventsIngest } from ${JSON.stringify(numericProofModule)};
globalThis.fetch = async (input) => {
  const { pathname } = new URL(input);
  if (pathname === "/v1/workspace") return Response.json({ id: "ws_local" });
  if (pathname === "/v1/user/workspaces") {
    return Response.json({ workspaces: [{ id: "ws_local", token: ${JSON.stringify(WORKSPACE_CANARY)} }] });
  }
  if (pathname === "/v0/tokens") {
    if (${JSON.stringify(mode)} === "bad-tokens-json") {
      return new Response('{"tokens":[{"name":"raw_events_ingest","token":"${INGEST_CANARY}"', { status: 200 });
    }
    return Response.json({ tokens: [{ name: "raw_events_ingest", token: ${JSON.stringify(INGEST_CANARY)} }] });
  }
  if (pathname === "/v0/events") {
    return Response.json({ error: "http://127.0.0.1:7181/v0/jobs/e?token=${SYNTHETIC_JWT}" }, { status: 500 });
  }
  return new Response("unexpected", { status: 404 });
};
await proveNumericFieldsEventsIngest(${JSON.stringify(dir)}, (ms) => ms, (msg) => {
  console.error(msg);
  process.exit(1);
});`,
    );

    assert.equal(result.status, 1);
    const combined = `${result.stdout}\n${result.stderr}`;
    for (const secret of [
      READ_CANARY,
      USER_CANARY,
      WORKSPACE_CANARY,
      INGEST_CANARY,
      SYNTHETIC_JWT,
    ]) {
      assert.equal(combined.includes(secret), false);
    }
    if (mode === "bad-tokens-json") {
      assert.match(combined, /numeric_fields proof token listing returned invalid JSON/);
    } else {
      assert.match(combined, /numeric_fields ingest failed: status=500 expected=3/);
    }
  }
});

test("entity_delete proof withholds job_url tokens when a delete job reports failed status", (context) => {
  const { dir, bin } = createFakeTb(
    context,
    `const args = process.argv.slice(2);
if (args.includes("endpoint") && args.includes("ls")) {
  process.stdout.write(JSON.stringify({ pipes: [{ name: "app_audit_events", url: "http://127.0.0.1:7181/v0/pipes/app_audit_events.json?token=${READ_CANARY}" }] }));
  process.exit(0);
}
if (args.includes("info")) {
  process.stdout.write(JSON.stringify({ local: { user_token: ${JSON.stringify(USER_CANARY)} } }));
  process.exit(0);
}
process.exit(2);`,
  );

  const result = runSnippet(
    bin,
    dir,
    `import { proveEntityDeletePredicates } from ${JSON.stringify(deleteProofModule)};
globalThis.fetch = async (input) => {
  const { pathname } = new URL(input);
  if (pathname === "/v1/workspace") return Response.json({ id: "ws_local" });
  if (pathname === "/v1/user/workspaces") {
    return Response.json({ workspaces: [{ id: "ws_local", token: ${JSON.stringify(WORKSPACE_CANARY)} }] });
  }
  if (pathname === "/v0/events") return Response.json({ successful_rows: 5, quarantined_rows: 0 });
  if (pathname === "/v0/datasources/deduped_exposures/delete") {
    return Response.json({ status: "working", job_id: "del-job-1" });
  }
  if (pathname === "/v0/jobs/del-job-1") {
    return Response.json({ status: "failed", job_url: "http://127.0.0.1:7181/v0/jobs/del-job-1?token=${SYNTHETIC_JWT}" });
  }
  return new Response("unexpected", { status: 404 });
};
await proveEntityDeletePredicates(${JSON.stringify(dir)}, (ms) => ms, (msg) => {
  console.error(msg);
  process.exit(1);
});`,
  );

  assert.equal(result.status, 1);
  const combined = `${result.stdout}\n${result.stderr}`;
  for (const secret of [READ_CANARY, USER_CANARY, WORKSPACE_CANARY, SYNTHETIC_JWT]) {
    assert.equal(combined.includes(secret), false);
  }
  assert.match(combined, /delete job failed \(status=failed\)/);
});

test("run() drains 256 KiB of redacted stdout under a slow reader before exiting on failure and keeps streams open on success", async (context) => {
  const line = `${"x".repeat(1023)}\n`;
  const expectedPrefixBytes = 256 * 1024;
  const { dir, bin } = createFakeTb(
    context,
    `const args = process.argv.slice(2);
if (args.includes("ok")) {
  process.stdout.write("ok-line\\n");
  process.exit(0);
}
const chunk = ${JSON.stringify(line)}.repeat(256);
process.stdout.write(chunk);
process.stdout.write("tail?token=" + ${JSON.stringify(SYNTHETIC_JWT)});
process.exitCode = 1;`,
  );

  const ok = runSnippet(
    bin,
    dir,
    `import { run } from ${JSON.stringify(processModule)};
await run("tb", ["ok"], ${JSON.stringify(dir)});
process.stdout.write("after-ok\\n");`,
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, "ok-line\nafter-ok\n");

  const failed = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { run } from ${JSON.stringify(processModule)};
await run("tb", ["fail"], ${JSON.stringify(dir)});`,
      ],
      {
        cwd: dir,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.pause();
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    const timer = setTimeout(() => {
      child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
      child.stdout.resume();
    }, 100);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({
        status,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });

  assert.equal(failed.status, 1);
  assert.equal(failed.stdout.includes(SYNTHETIC_JWT), false);
  assert.equal(failed.stdout.endsWith("tail?token=[REDACTED]"), true);
  assert.equal(
    Buffer.byteLength(failed.stdout, "utf8"),
    expectedPrefixBytes + Buffer.byteLength("tail?token=[REDACTED]", "utf8"),
  );
  assert.match(failed.stderr, /tinybird:local: tb fail failed with exit code 1/);
});
