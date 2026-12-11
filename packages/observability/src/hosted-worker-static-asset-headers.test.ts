import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { discoverDeployableWorkers, type HostedWorker } from "./hosted-worker-discovery.js";
import {
  parseHeadersFile,
  staticAssetHeaderFailures,
  staticAssetSecurityPolicy,
} from "./hosted-worker-static-asset-headers.js";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");

describe("hosted Worker static-asset security headers", () => {
  const workers = discoverDeployableWorkers(repoRoot);

  it("discovers every Worker that serves Workers Assets", () => {
    expect(
      workers
        .filter((worker) => worker.servesStaticAssets)
        .map((worker) => relative(repoRoot, worker.configPath))
        .sort(),
    ).toEqual(["apps/control-panel/wrangler.jsonc", "apps/marketing/wrangler.jsonc"]);
  });

  it("ships the hosted security policy on every asset-served path", () => {
    expect(staticAssetHeaderFailures(workers)).toEqual([]);
  });

  it("requires HSTS, nosniff, referrer policy, and anti-framing everywhere", () => {
    for (const name of ["splitch-marketing", "splitch-control-panel"]) {
      expect(staticAssetSecurityPolicy(name)).toMatchObject({
        "strict-transport-security": "max-age=31536000",
        "x-content-type-options": "nosniff",
        "referrer-policy": "strict-origin-when-cross-origin",
        "content-security-policy": "frame-ancestors 'none'",
        "x-frame-options": "DENY",
      });
    }
    expect(staticAssetSecurityPolicy("splitch-control-panel")["x-robots-tag"]).toBe(
      "noindex, nofollow",
    );
    expect(staticAssetSecurityPolicy("splitch-marketing")).not.toHaveProperty("x-robots-tag");
  });
});

describe("static-asset header gate failures", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function fixtureWorker(headers: string | undefined): HostedWorker {
    dir = mkdtempSync(join(tmpdir(), "static-asset-headers-"));
    mkdirSync(join(dir, "public"));
    if (headers !== undefined) writeFileSync(join(dir, "public", "_headers"), headers);
    return {
      configPath: join(dir, "wrangler.jsonc"),
      name: "splitch-marketing",
      mainPath: join(dir, "src/server.ts"),
      source: "",
      serviceNames: ["splitch-marketing"],
      referencedEntrypoints: [],
      servesStaticAssets: true,
    };
  }

  const complete = [
    "/*",
    "  Strict-Transport-Security: max-age=31536000",
    "  X-Content-Type-Options: nosniff",
    "  Referrer-Policy: strict-origin-when-cross-origin",
    "  Content-Security-Policy: frame-ancestors 'none'",
    "  X-Frame-Options: DENY",
    "",
  ].join("\n");

  it("accepts a complete catch-all rule", () => {
    expect(staticAssetHeaderFailures([fixtureWorker(complete)])).toEqual([]);
  });

  it("fails when the _headers file is missing", () => {
    expect(staticAssetHeaderFailures([fixtureWorker(undefined)])).toEqual([
      expect.stringContaining("serves static assets without"),
    ]);
  });

  it("fails when only /assets/* is covered", () => {
    const failures = staticAssetHeaderFailures([
      fixtureWorker(complete.replace("/*", "/assets/*")),
    ]);
    expect(failures).toEqual([expect.stringContaining('has no "/*" rule')]);
  });

  it("fails on a missing or weakened header", () => {
    const failures = staticAssetHeaderFailures([
      fixtureWorker(
        complete
          .replace("  X-Frame-Options: DENY\n", "")
          .replace("max-age=31536000", "max-age=31536000; includeSubDomains; preload"),
      ),
    ]);
    expect(failures).toEqual([
      expect.stringContaining("strict-transport-security"),
      expect.stringContaining("x-frame-options is undefined"),
    ]);
  });

  it("fails when a narrower rule detaches or repeats a policy header", () => {
    const failures = staticAssetHeaderFailures([
      fixtureWorker(
        `${complete}\n/brand/*\n  ! X-Frame-Options\n  X-Content-Type-Options: nosniff\n`,
      ),
    ]);
    expect(failures).toEqual([
      expect.stringContaining('"/brand/*" repeats x-content-type-options'),
      expect.stringContaining('"/brand/*" detaches x-frame-options'),
    ]);
  });

  it("ignores workers that do not serve static assets", () => {
    const worker = { ...fixtureWorker(undefined), servesStaticAssets: false };
    expect(staticAssetHeaderFailures([worker])).toEqual([]);
  });

  it("parses comments, patterns, set and detached headers", () => {
    const [rule] = parseHeadersFile("# note\n/*\n  X-Test: a: b\n  ! Server\n");
    expect(rule?.pattern).toBe("/*");
    expect(rule?.set.get("x-test")).toBe("a: b");
    expect(rule?.detached.has("server")).toBe(true);
    expect(() => parseHeadersFile("  X-Orphan: 1\n")).toThrow(/before any URL pattern/);
  });
});
