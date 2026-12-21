import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverStaticAssetWorkers,
  parseHeadersFile,
  type StaticAssetWorker,
  staticAssetHeaderFailures,
  staticAssetSecurityPolicy,
} from "./hosted-worker-static-asset-headers.js";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");

describe("hosted Worker static-asset security headers", () => {
  const workers = discoverStaticAssetWorkers(repoRoot);

  it("discovers every Wrangler config that serves Workers Assets", () => {
    expect(workers.map((worker) => relative(repoRoot, worker.configPath)).sort()).toEqual([
      "apps/control-panel/wrangler.jsonc",
      "apps/marketing/wrangler.jsonc",
      "packages/architecture/wrangler.jsonc",
    ]);
  });

  it("ships the hosted security policy on every asset-served path", () => {
    expect(staticAssetHeaderFailures(workers)).toEqual([]);
  });

  it("requires HSTS, nosniff, and referrer policy everywhere, anti-framing on app hosts", () => {
    for (const name of ["splitch-marketing", "splitch-control-panel", "splitch-specs"]) {
      expect(staticAssetSecurityPolicy(name).required).toMatchObject({
        "strict-transport-security": "max-age=31536000; includeSubDomains",
        "x-content-type-options": "nosniff",
        "referrer-policy": "strict-origin-when-cross-origin",
      });
    }
    for (const name of ["splitch-marketing", "splitch-control-panel"]) {
      expect(staticAssetSecurityPolicy(name).required).toMatchObject({
        "content-security-policy": "frame-ancestors 'none'",
        "x-frame-options": "DENY",
      });
    }
    expect(staticAssetSecurityPolicy("splitch-control-panel").required["x-robots-tag"]).toBe(
      "noindex, nofollow",
    );
    expect(staticAssetSecurityPolicy("splitch-marketing").forbidden).toContain("x-robots-tag");
  });
});

describe("static-asset header gate failures", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function tempDir(): string {
    dir = mkdtempSync(join(tmpdir(), "static-asset-headers-"));
    return dir;
  }

  function fixtureWorker(headers: string | undefined): StaticAssetWorker {
    const root = tempDir();
    mkdirSync(join(root, "public"));
    if (headers !== undefined) writeFileSync(join(root, "public", "_headers"), headers);
    return { configPath: join(root, "wrangler.jsonc"), name: "splitch-marketing" };
  }

  const complete = [
    "/*",
    "  Strict-Transport-Security: max-age=31536000; includeSubDomains",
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
          .replace("max-age=31536000; includeSubDomains", "max-age=31536000"),
      ),
    ]);
    expect(failures).toEqual([
      expect.stringContaining("strict-transport-security"),
      expect.stringContaining("x-frame-options is undefined"),
    ]);
  });

  it("fails on a repeated header that Cloudflare would comma-join", () => {
    const failures = staticAssetHeaderFailures([
      fixtureWorker(complete.replace("/*\n", "/*\n  Strict-Transport-Security: max-age=0\n")),
    ]);
    expect(failures).toEqual([
      expect.stringContaining('is "max-age=0, max-age=31536000; includeSubDomains"'),
    ]);
  });

  it("fails when a narrower rule detaches or repeats a policy header, indented or not", () => {
    const failures = staticAssetHeaderFailures([
      fixtureWorker(
        `${complete}\n/brand/*\n! Strict-Transport-Security\n  X-Content-Type-Options: nosniff\n`,
      ),
    ]);
    expect(failures).toEqual([
      expect.stringContaining('"/brand/*" repeats x-content-type-options'),
      expect.stringContaining('"/brand/*" detaches strict-transport-security'),
    ]);
  });

  it("fails when a public site sets a forbidden crawler opt-out", () => {
    const failures = staticAssetHeaderFailures([
      fixtureWorker(`${complete.trimEnd()}\n  X-Robots-Tag: noindex, nofollow\n`),
    ]);
    expect(failures).toEqual([expect.stringContaining('"/*" sets forbidden x-robots-tag')]);
  });

  it("discovers env-only assets without a Worker script and any Vite config extension", () => {
    const root = tempDir();
    const write = (path: string, text: string) => {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    write("site/wrangler.jsonc", '{ "name": "site", "env": { "production": { "assets": {} } } }');
    write("app/wrangler.jsonc", '{ "name": "app", "main": "src/server.ts" }');
    write("app/vite.config.mts", 'import { cloudflare } from "@cloudflare/vite-plugin";\n');
    write("api/wrangler.jsonc", '{ "name": "api", "main": "src/index.ts" }');
    write("site/fixtures/wrangler.jsonc", '{ "name": "fixture", "assets": {} }');
    expect(discoverStaticAssetWorkers(root).map((worker) => worker.name)).toEqual(["app", "site"]);
  });

  it("parses rules the way Cloudflare does", () => {
    const [rule, hosted] = parseHeadersFile(
      "# note\n/*\nX-Test: a: b\n  ! Server\nhttps://example.com/*\n  X-Test: c\n",
    );
    expect(rule?.pattern).toBe("/*");
    expect(rule?.set.get("x-test")).toBe("a: b");
    expect(rule?.detached.has("server")).toBe(true);
    expect(hosted?.pattern).toBe("https://example.com/*");
    expect(() => parseHeadersFile("  X-Orphan: 1\n")).toThrow(/before any URL pattern/);
  });
});
