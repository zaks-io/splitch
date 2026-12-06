import { readFileSync, rmSync, writeFileSync } from "node:fs";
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

function brandBuild(): void {
  const outDir = new URL("../../dist/", import.meta.url);
  const title = appConfig.title;
  if (title === undefined) throw new Error("likec4.app.config.ts sets no title");
  const replacedIcons = new Set<string>();
  for (const page of ["index.html", "404.html"]) {
    const path = fileURLToPath(new URL(page, outDir));
    const branded = brandHtml(readFileSync(path, "utf8"), title);
    writeFileSync(path, branded.html);
    replacedIcons.add(branded.replacedIcon);
  }
  for (const icon of replacedIcons) rmSync(fileURLToPath(new URL(icon, outDir)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) brandBuild();
