import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { robotsTxt, sitemapXml } from "./sitemap";

it.each([
  ["robots.txt", robotsTxt],
  ["sitemap.xml", sitemapXml],
] as const)("emits %s bytes from the canonical source", async (path, content) => {
  const output = await readFile(new URL(`../../dist/client/${path}`, import.meta.url));
  expect(output).toEqual(Buffer.from(content()));
});

it("prerenders a homepage that hydrates from the built client entry", async () => {
  const html = await readFile(new URL("../../dist/client/index.html", import.meta.url), "utf8");
  const entries = [...html.matchAll(/<script type="module"[^>]*\ssrc="([^"]+)"/g)].map(
    ([, src]) => src,
  );
  expect(entries).toEqual([expect.stringMatching(/^\/assets\/[\w-]+\.js$/)]);
  await expect(
    readFile(new URL(`../../dist/client${entries[0]}`, import.meta.url)),
  ).resolves.toBeTruthy();
});
