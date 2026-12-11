import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CONTROL_PANEL_SECURITY_HEADERS,
  HOSTED_PRODUCTION_SECURITY_HEADERS,
} from "@splitch/worker-runtime";
import type { HostedWorker } from "./hosted-worker-discovery.js";

/**
 * Workers Assets answers matching paths before the Worker runs, so
 * `wrapWorkerHandler` never stamps those responses. Cloudflare applies
 * `public/_headers` to them instead; it must carry the hosted runtime policy
 * plus anti-framing. Static files are identical in every environment, so HSTS
 * ships everywhere; browsers ignore it on plain-HTTP local servers.
 * https://developers.cloudflare.com/workers/static-assets/headers/
 */
const STATIC_ASSET_SECURITY_HEADERS = {
  ...HOSTED_PRODUCTION_SECURITY_HEADERS,
  "content-security-policy": CONTROL_PANEL_SECURITY_HEADERS["content-security-policy"],
  "x-frame-options": CONTROL_PANEL_SECURITY_HEADERS["x-frame-options"],
} as const satisfies Record<string, string>;

const STATIC_ASSET_POLICY_BY_WORKER: Record<string, Record<string, string>> = {
  "splitch-control-panel": {
    ...HOSTED_PRODUCTION_SECURITY_HEADERS,
    ...CONTROL_PANEL_SECURITY_HEADERS,
  },
};

export function staticAssetSecurityPolicy(workerName: string): Record<string, string> {
  return STATIC_ASSET_POLICY_BY_WORKER[workerName] ?? STATIC_ASSET_SECURITY_HEADERS;
}

interface HeadersRule {
  pattern: string;
  /** Lowercased header name to value. */
  set: Map<string, string>;
  /** Lowercased header names removed with `! Name`. */
  detached: Set<string>;
}

/** Parse Cloudflare's `_headers` format: unindented URL patterns, indented headers. */
export function parseHeadersFile(text: string): HeadersRule[] {
  const rules: HeadersRule[] = [];
  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (/^\s/.test(rawLine)) {
      addHeaderLine(rules.at(-1), line, index + 1);
      continue;
    }
    rules.push({ pattern: line, set: new Map(), detached: new Set() });
  }
  return rules;
}

function addHeaderLine(rule: HeadersRule | undefined, line: string, lineNumber: number): void {
  if (!rule) throw new Error(`_headers line ${lineNumber} has a header before any URL pattern`);
  if (line.startsWith("!")) {
    rule.detached.add(line.slice(1).trim().toLowerCase());
    return;
  }
  const colon = line.indexOf(":");
  if (colon <= 0) throw new Error(`_headers line ${lineNumber} is not "Name: value"`);
  rule.set.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
}

function staticAssetHeadersPath(worker: HostedWorker): string {
  return join(dirname(worker.configPath), "public", "_headers");
}

/**
 * Every asset-serving Worker's `/*` rule must carry its policy exactly; no other
 * rule may repeat or detach those headers.
 */
export function staticAssetHeaderFailures(workers: HostedWorker[]): string[] {
  return workers
    .filter((worker) => worker.servesStaticAssets)
    .flatMap((worker) => workerFailures(worker));
}

function workerFailures(worker: HostedWorker): string[] {
  const path = staticAssetHeadersPath(worker);
  if (!existsSync(path)) return [`${worker.name} serves static assets without ${path}`];
  const rules = parseHeadersFile(readFileSync(path, "utf8"));
  const catchAll = rules.find((rule) => rule.pattern === "/*");
  if (!catchAll) return [`${path} has no "/*" rule`];
  return Object.entries(staticAssetSecurityPolicy(worker.name)).flatMap(([name, expected]) => {
    const actual = catchAll.set.get(name);
    const failures =
      actual === expected
        ? []
        : [`${path} "/*" ${name} is ${JSON.stringify(actual)}, expected "${expected}"`];
    return [...failures, ...ruleConflicts(path, rules, catchAll, name)];
  });
}

/** Cloudflare joins repeated matches with ", ", which breaks single-token headers. */
function ruleConflicts(
  path: string,
  rules: HeadersRule[],
  catchAll: HeadersRule,
  name: string,
): string[] {
  return rules.flatMap((rule) => [
    ...(rule.detached.has(name) ? [`${path} "${rule.pattern}" detaches ${name}`] : []),
    ...(rule !== catchAll && rule.set.has(name)
      ? [`${path} "${rule.pattern}" repeats ${name}; set it only on "/*"`]
      : []),
  ]);
}
