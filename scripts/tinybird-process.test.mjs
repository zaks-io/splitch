import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { redactTinybirdOutput } from "./lib/tinybird-process.mjs";

const processModule = new URL("./lib/tinybird-process.mjs", import.meta.url).href;
const stickyCopyModule = new URL("./lib/tinybird-sticky-copy-clocks-proof.mjs", import.meta.url)
  .href;

// Assembled at runtime so secret scanners never mistake synthetic test fixtures for real JWTs.
const SYNTHETIC_JWT = ["p", "eyJsyntheticHeader", "syntheticPayload", "syntheticSig"].join(".");
const SYNTHETIC_USER_TOKEN = "synthetic-local-user-token-001";
const SYNTHETIC_WORKSPACE_TOKEN = "synthetic-local-workspace-token-002";
const SYNTHETIC_READ_TOKEN = "synthetic-local-read-token-003";
const SYNTHETIC_STDOUT_CANARY = "synthetic-failing-child-stdout-canary-004";

function createFakeTb(context, source) {
  const dir = mkdtempSync(join(tmpdir(), "tinybird-process-test-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "tb"), `#!${process.execPath}\n${source}\n`, { mode: 0o755 });
  return { dir, bin };
}

function runModuleSnippet(bin, cwd, code) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    encoding: "utf8",
    timeout: 10_000,
  });
}

test("redactTinybirdOutput scrubs URL token query params, bearer headers, Tinybird JWTs, and exact secrets", () => {
  const urlLine = `Job API URL: http://localhost:7181/v0/jobs/job-42?mode=replace&token=${SYNTHETIC_JWT}&wait=1#status`;
  const redactedUrl = redactTinybirdOutput(urlLine);
  assert.equal(
    redactedUrl,
    "Job API URL: http://localhost:7181/v0/jobs/job-42?mode=replace&token=[REDACTED]&wait=1#status",
  );
  assert.equal(redactTinybirdOutput(redactedUrl), redactedUrl);

  const encodedSecret = "synthetic token+with/chars=1";
  const mixed = [
    `Authorization: Bearer ${SYNTHETIC_USER_TOKEN}`,
    `raw=${SYNTHETIC_JWT}`,
    `user=${SYNTHETIC_USER_TOKEN}`,
    `encoded=${encodeURIComponent(encodedSecret)}`,
    'json={"url":"http://127.0.0.1:7181/v0/jobs/9?token=inline-query-secret"}',
    "plain=http://localhost:7181/v0/pipes/app_audit_events.json?limit=10",
  ].join("\n");

  const scrubbed = redactTinybirdOutput(mixed, [SYNTHETIC_USER_TOKEN, encodedSecret]);
  assert.equal(scrubbed.includes(SYNTHETIC_JWT), false);
  assert.equal(scrubbed.includes(SYNTHETIC_USER_TOKEN), false);
  assert.equal(scrubbed.includes(encodeURIComponent(encodedSecret)), false);
  assert.equal(scrubbed.includes("inline-query-secret"), false);
  assert.match(scrubbed, /Authorization: Bearer \[REDACTED\]/);
  assert.match(scrubbed, /raw=\[REDACTED\]/);
  assert.match(scrubbed, /user=\[REDACTED\]/);
  assert.match(scrubbed, /encoded=\[REDACTED\]/);
  assert.match(scrubbed, /\{"url":"http:\/\/127\.0\.0\.1:7181\/v0\/jobs\/9\?token=\[REDACTED\]"\}/);
  assert.match(
    scrubbed,
    /plain=http:\/\/localhost:7181\/v0\/pipes\/app_audit_events\.json\?limit=10/,
  );
});

test("run() redacts chunk-split localhost job URLs and generated local tokens on stdout and stderr", (context) => {
  const splitToken = `${SYNTHETIC_JWT}.tail`;
  const { dir, bin } = createFakeTb(
    context,
    `const url = "Job API URL: http://localhost:7181/v0/jobs/job-99?token=" + ${JSON.stringify(splitToken)} + "\\n";
const cut = url.indexOf("syntheticPayload");
process.stdout.write(url.slice(0, cut));
setTimeout(() => {
  process.stdout.write(url.slice(cut));
  process.stderr.write("local user=" + ${JSON.stringify(SYNTHETIC_USER_TOKEN)} + " ws=" + ${JSON.stringify(SYNTHETIC_WORKSPACE_TOKEN)} + "\\n");
  process.stdout.write("Done without trailing newline token=" + ${JSON.stringify(SYNTHETIC_WORKSPACE_TOKEN)});
}, 20);`,
  );

  const result = runModuleSnippet(
    bin,
    dir,
    `import { run } from ${JSON.stringify(processModule)};
await run("tb", ["copy", "run", "cp_deduped_exposures"], ${JSON.stringify(dir)}, {
  env: {
    TB_LOCAL_USER_TOKEN: ${JSON.stringify(SYNTHETIC_USER_TOKEN)},
    TB_LOCAL_WORKSPACE_TOKEN: ${JSON.stringify(SYNTHETIC_WORKSPACE_TOKEN)},
  },
});`,
  );

  assert.equal(result.status, 0, result.stderr);
  const combined = `${result.stdout}\n${result.stderr}`;
  assert.equal(combined.includes(SYNTHETIC_JWT), false);
  assert.equal(combined.includes("syntheticPayload"), false);
  assert.equal(combined.includes(SYNTHETIC_USER_TOKEN), false);
  assert.equal(combined.includes(SYNTHETIC_WORKSPACE_TOKEN), false);
  assert.match(
    result.stdout,
    /Job API URL: http:\/\/localhost:7181\/v0\/jobs\/job-99\?token=\[REDACTED\]/,
  );
  assert.match(result.stdout, /Done without trailing newline token=\[REDACTED\]/);
  assert.match(result.stderr, /local user=\[REDACTED\] ws=\[REDACTED\]/);
});

test("output() returns raw stdout on success and redacts stderr diagnostics on failure", (context) => {
  const { dir, bin } = createFakeTb(
    context,
    `const args = process.argv.slice(2);
if (args.includes("generate-tokens")) {
  process.stdout.write(JSON.stringify({
    user_token: ${JSON.stringify(SYNTHETIC_USER_TOKEN)},
    workspace_token: ${JSON.stringify(SYNTHETIC_WORKSPACE_TOKEN)},
  }));
  process.exit(0);
}
process.stdout.write("stdout-leak-canary=" + ${JSON.stringify(SYNTHETIC_STDOUT_CANARY)} + "\\n");
process.stderr.write("Copy failed at http://localhost:7181/v0/jobs/fail-1?token=" + ${JSON.stringify(SYNTHETIC_JWT)} + " for " + ${JSON.stringify(SYNTHETIC_WORKSPACE_TOKEN)} + "\\n");
process.exit(1);`,
  );

  const ok = runModuleSnippet(
    bin,
    dir,
    `import assert from "node:assert/strict";
import { output } from ${JSON.stringify(processModule)};
const raw = await output("tb", ["local", "generate-tokens"], ${JSON.stringify(dir)});
const parsed = JSON.parse(raw);
assert.equal(parsed.user_token, ${JSON.stringify(SYNTHETIC_USER_TOKEN)});
assert.equal(parsed.workspace_token, ${JSON.stringify(SYNTHETIC_WORKSPACE_TOKEN)});`,
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(`${ok.stdout}${ok.stderr}`.includes(SYNTHETIC_USER_TOKEN), false);
  assert.equal(`${ok.stdout}${ok.stderr}`.includes(SYNTHETIC_WORKSPACE_TOKEN), false);

  const failed = runModuleSnippet(
    bin,
    dir,
    `import { output, registerRedactedSecrets } from ${JSON.stringify(processModule)};
registerRedactedSecrets(${JSON.stringify(SYNTHETIC_USER_TOKEN)}, ${JSON.stringify(SYNTHETIC_WORKSPACE_TOKEN)});
await output("tb", ["sql", "SELECT 1"], ${JSON.stringify(dir)});`,
  );
  assert.equal(failed.status, 1);
  assert.equal(`${failed.stdout}${failed.stderr}`.includes(SYNTHETIC_JWT), false);
  assert.equal(`${failed.stdout}${failed.stderr}`.includes(SYNTHETIC_WORKSPACE_TOKEN), false);
  assert.equal(`${failed.stdout}${failed.stderr}`.includes(SYNTHETIC_STDOUT_CANARY), false);
  assert.match(
    failed.stderr,
    /Copy failed at http:\/\/localhost:7181\/v0\/jobs\/fail-1\?token=\[REDACTED\] for \[REDACTED\]/,
  );
});

test("proveStickyCopyClocksAfterExpiry redacts localhost Copy Job API token URLs from tb copy run", (context) => {
  const earlyMs = Date.parse("2026-07-01T00:00:00Z");
  const activationMs = Date.parse("2026-07-05T00:00:00Z");
  const activationRows = {
    app_epoch_activation: {
      targeting_key_hash: "v1:cccc-legacy",
      activation_ingest_ts_ms: Date.parse("2026-07-02T06:00:00Z"),
    },
    app_epoch_deleted_activation: {
      targeting_key_hash: "app-v2:dddd-reentered",
      applied_delete_before_ts_ms: Date.parse("2026-07-02T03:00:00Z"),
      activation_ingest_ts_ms: Date.parse("2026-07-02T05:00:00Z"),
    },
    app_epoch_stale_copy: {
      targeting_key_hash: "v1:eeee-legacy",
      activation_ingest_ts_ms: Date.parse("2026-07-02T02:00:00Z"),
    },
    app_alias_tie: {
      targeting_key_hash: "app-v2:tie",
      activation_ingest_ts_ms: 0,
    },
  };
  const { dir, bin } = createFakeTb(
    context,
    `const fs = require("node:fs");
const path = require("node:path");
const marker = path.join(process.cwd(), "copied.flag");
const args = process.argv.slice(2);
const activationRows = ${JSON.stringify(activationRows)};
const respond = (payload) => {
  process.stdout.write(JSON.stringify(payload));
  process.exit(0);
};
if (args.includes("endpoint") && args.includes("ls")) {
  respond({
    pipes: [{ name: "app_audit_events", url: "http://127.0.0.1:7181/v0/pipes/app_audit_events.json?token=" + ${JSON.stringify(SYNTHETIC_READ_TOKEN)} }],
  });
}
if (args.includes("info")) {
  respond({ local: { user_token: ${JSON.stringify(SYNTHETIC_USER_TOKEN)} } });
}
if (args.includes("copy") && args.includes("run")) {
  fs.writeFileSync(marker, "done");
  process.stdout.write("** Copy job url: http://localhost:7181/v0/jobs/copy-job-123?token=" + ${JSON.stringify(SYNTHETIC_JWT)} + "\\n");
  process.stdout.write("workspace_token=" + ${JSON.stringify(SYNTHETIC_WORKSPACE_TOKEN)} + "\\n");
  process.exit(0);
}
if (args.includes("sql")) {
  const query = args.at(-1) ?? "";
  if (query.includes("app_ttl_activation")) {
    respond({
      data: [{
        targeting_key_hash: "tk_ttl_repeat",
        targeting_key_version: "tk_ttl_repeat",
        first_ingest_ts_ms: ${earlyMs},
        first_exposure_ts_ms: ${earlyMs},
        first_server_received_at_ms: 0,
        activation_ingest_ts_ms: ${activationMs},
      }],
    });
  }
  if (query.includes("SELECT count() AS row_count")) {
    respond({ data: [{ row_count: 0 }] });
  }
  const activationMatch = Object.entries(activationRows).find(([appId]) => query.includes(appId));
  if (activationMatch) {
    respond({ data: [activationMatch[1]] });
  }
  const copied = fs.existsSync(marker);
  respond({
    data: [
      { targeting_key_hash: "tk_straddle", variant: copied ? "__multiple__" : "control" },
      { targeting_key_hash: "tk_conflict", variant: "__multiple__" },
    ],
  });
}
process.exit(2);`,
  );

  const result = runModuleSnippet(
    bin,
    dir,
    `import { existsSync } from "node:fs";
import { join } from "node:path";
import { proveStickyCopyClocksAfterExpiry } from ${JSON.stringify(stickyCopyModule)};
globalThis.fetch = async (input) => {
  const { pathname } = new URL(input);
  if (pathname === "/v1/workspace") return Response.json({ id: "ws_local" });
  if (pathname === "/v1/user/workspaces") {
    return Response.json({ workspaces: [{ id: "ws_local", token: ${JSON.stringify(SYNTHETIC_WORKSPACE_TOKEN)} }] });
  }
  if (pathname === "/v0/sql") {
    return Response.json({ data: [{ rows: existsSync(join(${JSON.stringify(dir)}, "copied.flag")) ? 0 : 1 }] });
  }
  return new Response("unexpected", { status: 404 });
};
await proveStickyCopyClocksAfterExpiry(${JSON.stringify(dir)}, (ms) => ms, (message) => {
  console.error(message);
  process.exit(1);
});`,
  );

  assert.equal(result.status, 0, result.stderr);
  const combined = `${result.stdout}\n${result.stderr}`;
  for (const secret of [
    SYNTHETIC_JWT,
    SYNTHETIC_USER_TOKEN,
    SYNTHETIC_WORKSPACE_TOKEN,
    SYNTHETIC_READ_TOKEN,
  ]) {
    assert.equal(combined.includes(secret), false);
  }
  assert.match(
    result.stdout,
    /\*\* Copy job url: http:\/\/localhost:7181\/v0\/jobs\/copy-job-123\?token=\[REDACTED\]/,
  );
  assert.match(result.stdout, /workspace_token=\[REDACTED\]/);
  assert.match(
    result.stdout,
    /✓ cp_deduped_exposures: Copy replace after raw TTL keeps sticky clocks, Variant quarantine, deletion cutoffs, and cross-epoch Activation eligibility/,
  );
});
