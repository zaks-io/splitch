import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelLink } from "./model";
import { architectureDir, repoPath } from "./workspace";

const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Pages, without their anchors, that an element, relationship, or deployment node links. A view's
 * link only points a reader at a page; it does not place the page in the architecture.
 */
export function ownedPages(links: readonly ModelLink[]): Set<string> {
  return new Set(
    links
      .filter(({ owner }) => !owner.startsWith("view "))
      .map(({ url }) => url.split("#")[0] ?? url),
  );
}

/** Check repository links against this checkout, including the GitHub links used by the static site. */
export function brokenLinks(links: readonly ModelLink[]): string[] {
  return links.flatMap((link) => {
    if (ABSOLUTE_URL.test(link.url) && !link.resolved?.startsWith("file:")) return [];
    if (link.resolved?.startsWith("file:") !== true) {
      return [`${link.owner}: link ${link.url} did not resolve to a file`];
    }
    const path = fileURLToPath(new URL(link.resolved));
    return existsSync(path)
      ? []
      : [`${link.owner}: link ${link.url} points at missing ${repoPath(path)}`];
  });
}

/**
 * A linked file outside this package must match one of the test task's turbo `inputs`, or turbo
 * can replay a cached pass after the file is renamed or deleted.
 */
export function uncachedLinks(links: readonly ModelLink[], inputs: readonly string[]): string[] {
  const root = "$TURBO_ROOT$/";
  const included: string[] = [];
  const excluded: string[] = [];
  for (const input of inputs) {
    const negated = input.startsWith("!");
    const pattern = negated ? input.slice(1) : input;
    if (pattern.startsWith(root)) (negated ? excluded : included).push(pattern.slice(root.length));
  }
  const covered = (path: string) =>
    included.some((glob) => matchesGlob(path, glob)) &&
    !excluded.some((glob) => matchesGlob(path, glob));
  return links.flatMap((link) => {
    if (link.resolved?.startsWith("file:") !== true) return [];
    const absolute = fileURLToPath(new URL(link.resolved));
    const path = repoPath(absolute);
    // A linked directory is covered when a glob covers its contents.
    const probe = existsSync(absolute) && statSync(absolute).isDirectory() ? `${path}/file` : path;
    if (path.startsWith("packages/architecture/") || covered(probe)) return [];
    return [
      `${link.owner}: link ${link.url} reaches ${path}, which no turbo input for the test covers`,
    ];
  });
}

interface ReservedTerm {
  pattern: RegExp;
  use: string;
  allowedWith?: RegExp;
}

// CONTEXT.md "Reserved language". Only terms with no legitimate infrastructure meaning are listed:
// workspace, account, bucket, and version are real Tinybird, Cloudflare, and R2 words here.
const RESERVED: readonly ReservedTerm[] = [
  { pattern: /\bVariations?\b/, use: "Variant" },
  { pattern: /\bTenants?\b/i, use: "App or Organization" },
  { pattern: /\barms?\b/, use: "Variant" },
  { pattern: /\b(?:unitId|subjectId)\b/, use: "Targeting Key" },
  { pattern: /\bconfigVersion\b/, use: "Experiment Run" },
  {
    pattern: /\bpublish(?:es|ed|ing)?\b/i,
    use: "Start, End, Conclude, or Promote; publish is only for Event Definition Versions",
    allowedWith: /Event Definition/,
  },
];

export interface SourceFile {
  path: string;
  text: string;
}

export function reservedTermProblems(files: readonly SourceFile[]): string[] {
  return files.flatMap(({ path, text }) =>
    text
      .split("\n")
      .map((line) => line.replace(/^(\s*link) \S+/, "$1"))
      .flatMap((line, index) =>
        RESERVED.filter(
          ({ pattern, allowedWith }) => pattern.test(line) && !allowedWith?.test(line),
        ).map(
          ({ pattern, use }) =>
            `${path}:${index + 1}: "${line.match(pattern)?.[0]}" is reserved language, use ${use}`,
        ),
      ),
  );
}

/** Hand-written model sources. Generated files mirror code identifiers and are checked at the source. */
export function handWrittenSources(): SourceFile[] {
  const modelDir = join(architectureDir, "model");
  return readdirSync(modelDir, { recursive: true, encoding: "utf8" })
    .filter(
      (file) => file.endsWith(".c4") && !file.endsWith(".gen.c4") && !file.endsWith(".local.c4"),
    )
    .sort()
    .map((file) => {
      const path = join(modelDir, file);
      return { path: repoPath(path), text: readFileSync(path, "utf8") };
    });
}
