import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import {
  CONTROL_PANEL_SECURITY_HEADERS,
  HOSTED_PRODUCTION_SECURITY_HEADERS,
} from "@splitch/worker-runtime";
import {
  isTestWranglerPath,
  listWranglerConfigs,
  readWranglerConfig,
  type WranglerConfig,
} from "./hosted-worker-discovery.js";

/**
 * Workers Assets answers matching paths before any Worker script runs, so
 * `wrapWorkerHandler` never stamps those responses. Cloudflare applies
 * `public/_headers` to them instead; it must carry the hosted runtime policy.
 * Static files are identical in every environment, so HSTS ships everywhere;
 * browsers ignore it on plain-HTTP local servers.
 * https://developers.cloudflare.com/workers/static-assets/headers/
 */
interface StaticAssetPolicy {
  required: Record<string, string>;
  /** Headers no rule may set, such as a crawler opt-out on a public site. */
  forbidden: readonly string[];
}

const ANTI_FRAMING = {
  "content-security-policy": CONTROL_PANEL_SECURITY_HEADERS["content-security-policy"],
  "x-frame-options": CONTROL_PANEL_SECURITY_HEADERS["x-frame-options"],
} as const;

const DEFAULT_POLICY: StaticAssetPolicy = {
  required: HOSTED_PRODUCTION_SECURITY_HEADERS,
  forbidden: [],
};

const POLICY_BY_WORKER: Record<string, StaticAssetPolicy> = {
  "splitch-control-panel": {
    required: { ...HOSTED_PRODUCTION_SECURITY_HEADERS, ...CONTROL_PANEL_SECURITY_HEADERS },
    forbidden: [],
  },
  "splitch-marketing": {
    required: { ...HOSTED_PRODUCTION_SECURITY_HEADERS, ...ANTI_FRAMING },
    forbidden: ["x-robots-tag"],
  },
};

export function staticAssetSecurityPolicy(workerName: string): StaticAssetPolicy {
  return POLICY_BY_WORKER[workerName] ?? DEFAULT_POLICY;
}

export interface StaticAssetWorker {
  configPath: string;
  name: string;
}

const VITE_CONFIG_NAMES = ["ts", "mts", "cts", "js", "mjs", "cjs"].map(
  (extension) => `vite.config.${extension}`,
);

/**
 * Every non-test Wrangler config that serves Workers Assets: an `assets` entry
 * (top level or any env, with or without a Worker script), or the Cloudflare
 * Vite plugin, which uploads the client build with no `assets` entry.
 */
export function discoverStaticAssetWorkers(root: string): StaticAssetWorker[] {
  return listWranglerConfigs(root)
    .filter((configPath) => !isTestWranglerPath(relative(root, configPath)))
    .flatMap((configPath) => {
      const config = readWranglerConfig(configPath);
      if (!servesStaticAssets(config, dirname(configPath))) return [];
      return [{ configPath, name: config.name ?? relative(root, configPath) }];
    });
}

function servesStaticAssets(config: WranglerConfig, workerDir: string): boolean {
  if (config.assets !== undefined) return true;
  if (Object.values(config.env ?? {}).some((target) => target?.assets !== undefined)) return true;
  return VITE_CONFIG_NAMES.some((fileName) => {
    const path = join(workerDir, fileName);
    return existsSync(path) && readFileSync(path, "utf8").includes("@cloudflare/vite-plugin");
  });
}

interface HeadersRule {
  pattern: string;
  /** Lowercased header name to value; repeats join with ", " as Cloudflare does. */
  set: Map<string, string>;
  /** Lowercased header names removed with `! Name`. */
  detached: Set<string>;
}

/** Cloudflare's own test: a rule starts at a line beginning with `/` or `scheme://`. */
const URL_PATTERN_LINE = /^(\S+:\/\/|\/)/;

/** Parse `_headers` the way Cloudflare does; indentation carries no meaning. */
export function parseHeadersFile(text: string): HeadersRule[] {
  const rules: HeadersRule[] = [];
  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (URL_PATTERN_LINE.test(line)) {
      rules.push({ pattern: line, set: new Map(), detached: new Set() });
      continue;
    }
    addHeaderLine(rules.at(-1), line, index + 1);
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
  const name = line.slice(0, colon).trim().toLowerCase();
  const value = line.slice(colon + 1).trim();
  const existing = rule.set.get(name);
  rule.set.set(name, existing === undefined ? value : `${existing}, ${value}`);
}

/**
 * Each asset-serving Worker's `/*` rule must carry its policy exactly. No other
 * rule may repeat (Cloudflare comma-joins matches) or detach those headers, and
 * no rule may set a forbidden header.
 */
export function staticAssetHeaderFailures(workers: StaticAssetWorker[]): string[] {
  return workers.flatMap((worker) => workerFailures(worker));
}

function workerFailures(worker: StaticAssetWorker): string[] {
  const path = join(dirname(worker.configPath), "public", "_headers");
  if (!existsSync(path)) return [`${worker.name} serves static assets without ${path}`];
  const rules = parseHeadersFile(readFileSync(path, "utf8"));
  const catchAll = rules.find((rule) => rule.pattern === "/*");
  if (!catchAll) return [`${path} has no "/*" rule`];
  const policy = staticAssetSecurityPolicy(worker.name);
  const required = Object.entries(policy.required).flatMap(([name, expected]) => {
    const actual = catchAll.set.get(name);
    const failures =
      actual === expected
        ? []
        : [`${path} "/*" ${name} is ${JSON.stringify(actual)}, expected "${expected}"`];
    return [...failures, ...ruleConflicts(path, rules, catchAll, name)];
  });
  const forbidden = policy.forbidden.flatMap((name) =>
    rules
      .filter((rule) => rule.set.has(name))
      .map((rule) => `${path} "${rule.pattern}" sets forbidden ${name}`),
  );
  return [...required, ...forbidden];
}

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
