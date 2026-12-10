import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { brandBuild, brandHtml } from "./brand-html";

const likec4Html = `<!DOCTYPE html>
<html lang="en-US">
  <head>
    <link rel="icon" type="image/svg+xml" href="./assets/favicon-CeB0sGK2.svg">
    <title>LikeC4</title>
    <script type="module" src="./assets/index-abc.js"></script>
  </head>
</html>`;

describe("brandHtml", () => {
  it("swaps LikeC4's icon and title for splitch's", () => {
    const { html, replacedIcon } = brandHtml(likec4Html, "splitch architecture");

    expect(replacedIcon).toBe("assets/favicon-CeB0sGK2.svg");
    expect(html).toContain('<link rel="icon" href="./favicon.ico" sizes="32x32">');
    expect(html).toContain('<link rel="apple-touch-icon" href="./apple-touch-icon.png">');
    expect(html).toContain("<title>splitch architecture</title>");
    expect(html).not.toContain("LikeC4");
    expect(html).not.toContain("favicon-CeB0sGK2.svg");
  });

  it("fails when LikeC4's HTML no longer has the tags it replaces", () => {
    expect(() => brandHtml("<html><title>LikeC4</title></html>", "splitch")).toThrow(
      "expected one icon link in LikeC4's HTML, found 0",
    );
    expect(() =>
      brandHtml(likec4Html.replace("<title>LikeC4</title>", ""), "splitch architecture"),
    ).toThrow("expected one title in LikeC4's HTML, found 0");
  });
});

describe("brandBuild", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function likec4Build(): { outDir: string; publicDir: string } {
    const root = mkdtempSync(join(tmpdir(), "splitch-brand-build-"));
    roots.push(root);
    const outDir = join(root, "dist");
    const publicDir = join(root, "public");
    mkdirSync(join(outDir, "assets"), { recursive: true });
    mkdirSync(join(publicDir, "brand"), { recursive: true });
    writeFileSync(join(outDir, "index.html"), likec4Html);
    writeFileSync(join(outDir, "404.html"), likec4Html);
    writeFileSync(join(outDir, "assets/favicon-CeB0sGK2.svg"), "<svg/>");
    writeFileSync(join(outDir, "favicon.ico"), "likec4 icon");
    writeFileSync(join(publicDir, "favicon.ico"), "splitch icon");
    writeFileSync(join(publicDir, "brand/splitch-mark.png"), "splitch mark");
    return { outDir, publicDir };
  }

  it("ships splitch's icons over the ones LikeC4 copies in", () => {
    const { outDir, publicDir } = likec4Build();

    brandBuild(outDir, publicDir, "splitch architecture");

    expect(readFileSync(join(outDir, "favicon.ico"), "utf8")).toBe("splitch icon");
    expect(readFileSync(join(outDir, "brand/splitch-mark.png"), "utf8")).toBe("splitch mark");
    expect(existsSync(join(outDir, "assets/favicon-CeB0sGK2.svg"))).toBe(false);
    expect(readFileSync(join(outDir, "index.html"), "utf8")).not.toContain("LikeC4");
  });

  it("serves a 404 that works at any depth, without the app shell", () => {
    const { outDir, publicDir } = likec4Build();

    brandBuild(outDir, publicDir, "splitch architecture");

    const notFound = readFileSync(join(outDir, "404.html"), "utf8");
    expect(notFound).toContain("<title>Page not found · splitch architecture</title>");
    expect(notFound).toContain('<a href="/">Back to splitch architecture</a>');
    expect(notFound).not.toContain("./assets/");
    expect(notFound).not.toContain('="./');
  });

  it("copies an optional test-status snapshot into the built site when present", () => {
    const { outDir, publicDir } = likec4Build();
    const snapshot = join(outDir, "..", "test-status.json");
    writeFileSync(snapshot, '{"version":1,"nodes":{}}');

    brandBuild(outDir, publicDir, "splitch architecture", snapshot);

    expect(readFileSync(join(outDir, "test-status.json"), "utf8")).toBe('{"version":1,"nodes":{}}');
  });
});
