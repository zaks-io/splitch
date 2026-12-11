import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildSync } from "esbuild";

const root = dirname(fileURLToPath(import.meta.url));

export const firstExposureModule = buildSync({
  stdin: {
    contents:
      'export { parseFirstExposureInput, firstExposureAssignment, firstExposureReceipt } from "./first-exposure"; export { makeHttpExposureIngestSink } from "../exposure-redemption";',
    resolveDir: root,
  },
  bundle: true,
  format: "iife",
  globalName: "firstExposureModule",
  write: false,
}).outputFiles[0]?.text;
if (!firstExposureModule) throw new Error("First Exposure test worker bundle is missing");

export function readSource(name: string): string {
  return readFileSync(join(root, name), "utf8");
}

export function stripImport(source: string, from: string): string {
  return source.replace(
    new RegExp(`^import[\\s\\S]*?from ["']${escapeRegExp(from)}["'];?\\s*`, "m"),
    "",
  );
}

export function stripImports(source: string, froms: string[]): string {
  let next = source;
  for (const from of froms) next = stripImport(next, from);
  return next;
}

// These harnesses manually run alarms. Keep automatic wakeups away from the
// test while allowing timed waits in the production writer to advance.
export function assignmentTestClock(): string {
  return `
const wallClock = Date.now;
let clockOffset = 86_400_000;
Date.now = () => wallClock() + clockOffset;
function advanceToAlarm(at) {
  if (at !== null) clockOffset = Math.max(clockOffset, at - wallClock());
}
`;
}

export function assignmentLegacyInventorySource(): string {
  return stripExport(
    stripImports(readSource("assignment-legacy-inventory.ts"), [
      "@splitch/contracts",
      "@splitch/privacy",
      "./assignment-legacy-snapshot",
      "./holdover-write-app-inventory",
      "./kv-assignment-store",
    ]),
  );
}

export function assignmentProjectionSource(): string {
  return [
    stripImports(readSource("assignment-winner-storage.ts"), [
      "./assignment-store",
      "./first-exposure",
    ]),
    stripImports(readSource("assignment-legacy-snapshot.ts"), [
      "@splitch/contracts",
      "./assignment-store",
    ]),
    stripImports(readSource("assignment-legacy-import.ts"), [
      "@splitch/privacy",
      "./assignment-store",
      "./assignment-legacy-snapshot",
      "./assignment-winner-storage",
    ]),
    stripImport(readSource("assignment-projection.ts"), "./assignment-store"),
  ]
    .map(stripExport)
    .join("\n");
}

export function assignmentDoSource(): string {
  return stripIsRecordHelpers(
    stripImports(readSource("assignment-store-do.ts"), [
      "@splitch/contracts",
      "./assignment-legacy-snapshot",
      "cloudflare:workers",
      "../env",
      "../evaluation-commit-sink",
      "../exposure-redemption",
      "./app-identity-reset-fence",
      "./assignment-projection",
      "./assignment-store",
      "./assignment-store-input",
      "./assignment-store-writer",
      "./first-exposure",
      "./holdover-write-outbox-core",
    ]),
  );
}

export function stripIsRecordHelpers(source: string): string {
  return source.replace(
    /\nfunction isRecord\(value: unknown\): value is Record<string, unknown> \{[\s\S]*?\n\}\n\nfunction requireString\(value: Record<string, unknown>, key: string\): string \{[\s\S]*?\n\}\n/,
    "\n",
  );
}

export function stripExport(source: string): string {
  // Drop re-exports entirely. A dangling `from "…"` becomes a runtime lookup
  // when these sources are concatenated into the Miniflare worker.
  return source
    .replace(/^export\s+type\s+\{[\s\S]*?\}\s+from\s+["'][^"']+["'];?\s*/gm, "")
    .replace(/^export\s+\{[\s\S]*?\}\s+from\s+["'][^"']+["'];?\s*/gm, "")
    .replace(/^export\s+type\s+\{[\s\S]*?\};?\s*/gm, "")
    .replace(/^export\s+\{[\s\S]*?\};?\s*/gm, "")
    .replace(/^export /gm, "");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
