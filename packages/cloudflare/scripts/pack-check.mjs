#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeSourceDigest,
  computeTreeDigest,
  verifyBuildStamp,
} from "../../../scripts/release/build-stamp.mjs";
import { assertPublishKeepsManifest } from "../../../scripts/release/publish-manifest-probe.mjs";
import {
  assertPackedTarball,
  createStagingDirectory,
  pack,
  packageRoot,
  tarballName,
} from "./pack-staging.mjs";

const require = createRequire(import.meta.url);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function assertConsumerRpcTypecheck(stagingDir, tarballPath) {
  const consumer = join(stagingDir, "consumer");
  const installedPackage = join(consumer, "node_modules", "@splitch", "cloudflare");
  mkdirSync(installedPackage, { recursive: true });
  execFileSync("tar", ["-xzf", tarballPath, "-C", installedPackage, "--strip-components=1"]);

  const wranglerPackageDir = dirname(require.resolve("wrangler/package.json"));
  symlinkSync(wranglerPackageDir, join(consumer, "node_modules", "wrangler"), "dir");

  const integrationDir = join(consumer, ".splitch", "cloudflare", "production");
  mkdirSync(integrationDir, { recursive: true });
  writeFileSync(
    join(integrationDir, "worker.ts"),
    'export { default, SplitchState } from "@splitch/cloudflare/worker";\n',
  );
  writeFileSync(
    join(integrationDir, "wrangler.jsonc"),
    JSON.stringify({
      name: "splitch-config-consumer-production",
      main: "worker.ts",
      compatibility_date: "2026-08-22",
      compatibility_flags: ["nodejs_compat"],
      durable_objects: { bindings: [{ name: "SPLITCH_STATE", class_name: "SplitchState" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["SplitchState"] }],
    }),
  );
  writeFileSync(
    join(consumer, "wrangler.jsonc"),
    JSON.stringify({
      name: "consumer-app",
      compatibility_date: "2026-08-22",
      services: [{ binding: "SPLITCH", service: "splitch-config-consumer-production" }],
      env: { preview: {} },
    }),
  );

  execFileSync(
    process.execPath,
    [
      join(wranglerPackageDir, "bin", "wrangler.js"),
      "types",
      "--config",
      "wrangler.jsonc",
      "--config",
      ".splitch/cloudflare/production/wrangler.jsonc",
    ],
    { cwd: consumer, stdio: "pipe" },
  );

  writeFileSync(
    join(consumer, "index.ts"),
    `import type {
  CloudflareErrorCode,
  CloudflareResolutionDetails,
  CloudflareResolutionReason,
  CloudflareRuntimeStatus,
  CloudflareVariantValue,
} from "@splitch/cloudflare";

export default {
  async fetch(_request: Request, env: Env): Promise<Response> {
    if (!env.SPLITCH) return new Response("missing", { status: 500 });
    const value: CloudflareVariantValue = await env.SPLITCH.evaluate("new-checkout", {
      targetingKey: "user-1",
      idempotencyKey: "req-1",
      defaultValue: false,
    });
    const details: CloudflareResolutionDetails = await env.SPLITCH.evaluateDetails("new-checkout", {
      targetingKey: "user-1",
      idempotencyKey: "req-2",
      defaultValue: { enabled: false, nested: [1, "a", null] },
    });
    const reason: CloudflareResolutionReason = details.reason;
    const errorCode: CloudflareErrorCode | undefined = details.errorCode;
    const runtime: CloudflareRuntimeStatus = await env.SPLITCH.status();
    return Response.json({ value, reason, errorCode, runtime });
  },
};
`,
  );
  writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "es2022",
        lib: ["ES2022"],
        module: "esnext",
        moduleResolution: "bundler",
        strict: true,
        noEmit: true,
      },
      include: [
        "index.ts",
        "worker-configuration.d.ts",
        ".splitch/cloudflare/production/worker.ts",
      ],
    }),
  );

  execFileSync(process.execPath, [require.resolve("typescript/bin/tsc6"), "-p", "tsconfig.json"], {
    cwd: consumer,
    stdio: "inherit",
  });
}

verifyBuildStamp("cloudflare", repoRoot);
const sourceBefore = computeSourceDigest("cloudflare", repoRoot);
const distBefore = computeTreeDigest(join(packageRoot, "dist"));
const manifestBefore = readFileSync(join(packageRoot, "package.json"), "utf8");
const staging = createStagingDirectory();
try {
  assertPublishKeepsManifest(staging);
  const name = tarballName(pack(staging, staging));
  const tarballPath = join(staging, name);
  assertPackedTarball(tarballPath);
  assertConsumerRpcTypecheck(staging, tarballPath);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
if (computeSourceDigest("cloudflare", repoRoot) !== sourceBefore)
  throw new Error("pack:check mutated build inputs");
if (computeTreeDigest(join(packageRoot, "dist")) !== distBefore)
  throw new Error("pack:check mutated dist");
if (readFileSync(join(packageRoot, "package.json"), "utf8") !== manifestBefore)
  throw new Error("pack:check mutated package.json");
console.log("@splitch/cloudflare pack check passed");
