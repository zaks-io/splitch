import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import appConfig from "../../likec4.app.config";

// LikeC4 has no option for the page's icon or its pre-render title, so the build swaps both in the
// HTML it writes. The icons are the ones `pnpm brand:assets` writes to public/.
const BRAND_HEAD = [
  '<link rel="icon" href="./favicon.ico" sizes="32x32">',
  '<link rel="apple-touch-icon" href="./apple-touch-icon.png">',
];

const ICON_LINK = /<link rel="icon"[^>]*href="\.\/(assets\/favicon-[\w-]+\.svg)"[^>]*>/g;
const TITLE = /<title>[^<]*<\/title>/g;

function single(html: string, pattern: RegExp, what: string): RegExpMatchArray {
  const matches = [...html.matchAll(pattern)];
  const [match] = matches;
  if (matches.length !== 1 || match === undefined) {
    throw new Error(`expected one ${what} in LikeC4's HTML, found ${matches.length}`);
  }
  return match;
}

/** The HTML with splitch's icons and title, and the LikeC4 icon asset it no longer links. */
export function brandHtml(html: string, title: string): { html: string; replacedIcon: string } {
  const [iconLink, replacedIcon] = single(html, ICON_LINK, "icon link");
  const [titleTag] = single(html, TITLE, "title");
  if (replacedIcon === undefined) throw new Error("LikeC4's icon link names no asset");
  return {
    html: html
      .replace(iconLink, BRAND_HEAD.join("\n    "))
      .replace(titleTag, `<title>${title}</title>`),
    replacedIcon,
  };
}

/**
 * Served for any path with no file, at any depth, so it links only absolute URLs and carries its
 * own styles. LikeC4's 404.html is the app shell, whose relative asset URLs break below the root.
 */
export function notFoundPage(title: string): string {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Page not found · ${title}</title>
    <link rel="icon" href="/favicon.ico" sizes="32x32">
    <style>
      :root { color-scheme: light dark; font-family: "Inter Variable", "Inter", system-ui, sans-serif; }
      body { margin: 0; min-height: 100vh; display: grid; place-content: center; gap: 1rem;
        padding: 2rem; background: #f8f9fb; color: #111419; text-align: center; }
      h1 { margin: 0; font-size: 1.5rem; letter-spacing: -0.02em; }
      p { margin: 0; color: #4b5563; }
      a { color: #1e4fb8; font-weight: 600; }
      @media (prefers-color-scheme: dark) {
        body { background: #0a0c10; color: #f8f9fb; }
        p { color: #7c8492; }
        a { color: #4f86e8; }
      }
    </style>
  </head>
  <body>
    <h1>Page not found</h1>
    <p>The diagrams all live under the site root.</p>
    <p><a href="/">Back to ${title}</a></p>
  </body>
</html>
`;
}

/**
 * Brands the site LikeC4 wrote to `outDir`. LikeC4 copies its own favicon.ico after `publicDir`,
 * so public/ is copied again on top of the build.
 */
export function brandBuild(
  outDir: string,
  publicDir: string,
  title: string,
  testStatusPath?: string,
): void {
  const indexPath = join(outDir, "index.html");
  const index = brandHtml(readFileSync(indexPath, "utf8"), title);
  writeFileSync(indexPath, index.html);
  rmSync(join(outDir, index.replacedIcon));
  writeFileSync(join(outDir, "404.html"), notFoundPage(title));
  cpSync(publicDir, outDir, { recursive: true });
  if (testStatusPath && existsSync(testStatusPath)) {
    cpSync(testStatusPath, join(outDir, "test-status.json"));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const title = appConfig.title;
  if (title === undefined) throw new Error("likec4.app.config.ts sets no title");
  brandBuild(
    fileURLToPath(new URL("../../dist/", import.meta.url)),
    fileURLToPath(new URL("../../public/", import.meta.url)),
    title,
    fileURLToPath(new URL("../../../../.architecture/test-status.json", import.meta.url)),
  );
}
