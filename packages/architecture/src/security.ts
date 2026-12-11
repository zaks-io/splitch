import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LikeC4 } from "likec4";
import { containerOf } from "./conformance/bindings";
import type { DeployedWorker } from "./conformance/wrangler";
import type { ModelSnapshot } from "./model";
import { architectureDir, repoRoot } from "./workspace";

const SECURITY_VIEW_IDS = [
  "security-threat-model",
  "security-public-edge-and-integrations",
  "security-auth-and-delegation",
  "security-isolation-and-privacy",
] as const;

const SECURITY_MODEL_URL =
  "https://github.com/zaks-io/splitch/blob/main/docs/spec/platform/security-model.md";

const SECURITY_VIEWS_C4_PATH = "model/views/security-threat-model.c4";

const SECURITY_DOC_PATHS = [
  "docs/spec/platform/security-model.md",
  "docs/architecture/system-architecture.md",
] as const;

const VIEW_LINK = /\[\[view:([a-z0-9-]+)(?:\|[^\]]+)?\]\]/g;
const DOC_SECURITY_VIEW_REF = /`(security-[a-z0-9-]+)`/g;
const VIEW_CONTEXT_BLOCK = /\bviews?\b|security-threat-model\.c4/i;
const VIEW_HEADER = /^\s*view\s+([a-z0-9-]+)\s*\{/;
const DECLARED_EDGE =
  /^\s*(?:include\s+)?([a-z0-9-]+(?:\.[a-z0-9-]+)*)\s*->\s*([a-z0-9-]+(?:\.[a-z0-9-]+)*)\s+with\s*\{/;

interface SecurityViewNode {
  readonly id: string;
  readonly navigateTo: string | null;
}

interface SecurityViewEdge {
  readonly source: string;
  readonly target: string;
  readonly label: string;
}

interface DeclaredViewEdge {
  readonly source: string;
  readonly target: string;
}

interface SecurityViewSnapshot {
  readonly id: string;
  readonly description: string;
  readonly links: readonly string[];
  readonly nodes: readonly SecurityViewNode[];
  readonly edges: readonly SecurityViewEdge[];
  readonly declaredEdges: readonly DeclaredViewEdge[];
}

export interface SecuritySnapshot {
  readonly indexDescription: string;
  readonly views: ReadonlyMap<string, SecurityViewSnapshot>;
}

export interface SecurityDoc {
  readonly path: string;
  readonly text: string;
}

function parseDeclaredEdgesByView(source: string): Map<string, DeclaredViewEdge[]> {
  const byView = new Map<string, DeclaredViewEdge[]>();
  let currentView: string | null = null;
  for (const line of source.split("\n")) {
    const header = VIEW_HEADER.exec(line);
    if (header?.[1]) {
      currentView = header[1];
      byView.set(currentView, []);
      continue;
    }
    if (currentView === null) continue;
    const edge = DECLARED_EDGE.exec(line);
    if (edge?.[1] && edge[2]) {
      byView.get(currentView)?.push({ source: edge[1], target: edge[2] });
    }
  }
  return byView;
}

export async function loadSecuritySnapshot(directory = architectureDir): Promise<SecuritySnapshot> {
  const workspace = await LikeC4.fromWorkspace(directory, {
    throwIfInvalid: true,
    logger: false,
  });
  const model = await workspace.computedModel();
  const declaredByView = parseDeclaredEdgesByView(
    readFileSync(join(directory, SECURITY_VIEWS_C4_PATH), "utf8"),
  );
  const views = new Map<string, SecurityViewSnapshot>();
  for (const id of SECURITY_VIEW_IDS) {
    const view = model.view(id);
    views.set(id, {
      id,
      description: view.description.md ?? view.description.text ?? "",
      links: view.links.map((link) => link.url),
      nodes: [...view.nodes()].map((node) => ({
        id: node.id,
        navigateTo: node.$node.navigateTo ?? null,
      })),
      edges: [...view.edges()].map((edge) => ({
        source: edge.source.id,
        target: edge.target.id,
        label: edge.label ?? "",
      })),
      declaredEdges: declaredByView.get(id) ?? [],
    });
  }
  return {
    indexDescription:
      model.view("index").description.md ?? model.view("index").description.text ?? "",
    views,
  };
}

export function loadSecurityDocs(root = repoRoot): SecurityDoc[] {
  return SECURITY_DOC_PATHS.map((path) => ({
    path,
    text: readFileSync(join(root, path), "utf8"),
  }));
}

function linkedViews(markdown: string): string[] {
  return [...markdown.matchAll(VIEW_LINK)].flatMap((match) => (match[1] ? [match[1]] : []));
}

function reachableSecurityViews(snapshot: SecuritySnapshot): Set<string> {
  const reachable = new Set<string>(linkedViews(snapshot.indexDescription));
  const queue = [...reachable];
  while (queue.length > 0) {
    const current = queue.shift();
    const view = current === undefined ? undefined : snapshot.views.get(current);
    if (view === undefined) continue;
    const targets = [
      ...linkedViews(view.description),
      ...view.nodes.flatMap((node) => (node.navigateTo ? [node.navigateTo] : [])),
    ];
    for (const target of targets) {
      if (reachable.has(target)) continue;
      reachable.add(target);
      queue.push(target);
    }
  }
  return reachable;
}

function droppedDeclaredEdgeProblems(view: SecurityViewSnapshot): string[] {
  const rendered = new Set(view.edges.map((edge) => `${edge.source} -> ${edge.target}`));
  return view.declaredEdges
    .filter(({ source, target }) => !rendered.has(`${source} -> ${target}`))
    .map(
      ({ source, target }) =>
        `${view.id}: declared edge ${source} -> ${target} did not survive LikeC4 computation`,
    );
}

function viewProblemsFor(
  id: string,
  reachable: ReadonlySet<string>,
  snapshot: SecuritySnapshot,
  shown: Set<string>,
): string[] {
  const missing = reachable.has(id) ? [] : [`${id}: not reachable from view index`];
  const view = snapshot.views.get(id);
  if (view === undefined) return [...missing, `${id}: view is missing`];
  for (const node of view.nodes) shown.add(node.id);
  const linkProblems = view.links.includes(SECURITY_MODEL_URL)
    ? []
    : [`${id}: missing Security model link (${SECURITY_MODEL_URL})`];
  const edgeProblems = view.edges
    .filter((edge) => edge.label.trim() === "" || edge.label === "[...]")
    .map((edge) => `${id}: ${edge.source} -> ${edge.target} has unlabeled or collapsed edge`);
  return [...missing, ...linkProblems, ...edgeProblems, ...droppedDeclaredEdgeProblems(view)];
}

/**
 * Checks that every security view is reachable from System context, links to security-model.md,
 * renders every declared edge with a label, shows every deployed Worker, and covers every
 * #trust-boundary element.
 */
export function securityViewProblems(
  model: ModelSnapshot,
  workers: readonly DeployedWorker[],
  snapshot: SecuritySnapshot,
): string[] {
  const reachable = reachableSecurityViews(snapshot);
  const shown = new Set<string>();
  const perView = SECURITY_VIEW_IDS.flatMap((id) =>
    viewProblemsFor(id, reachable, snapshot, shown),
  );
  const overviewNodes = new Set(
    snapshot.views.get("security-threat-model")?.nodes.map((node) => node.id) ?? [],
  );
  const missingWorkers = workers
    .map(containerOf)
    .filter((fqn) => !overviewNodes.has(fqn))
    .map((fqn) => `security-threat-model: missing deployed Worker ${fqn}`);
  const unshownBoundaries = model.elements
    .filter((element) => element.tags?.includes("trust-boundary") && !shown.has(element.fqn))
    .map((element) => `${element.fqn}: tagged #trust-boundary but appears in no security view`);
  return [...perView, ...missingWorkers, ...unshownBoundaries];
}

function referencedViewIds(markdown: string): Set<string> {
  const ids = new Set<string>();
  for (const block of markdown.split(/\n\s*\n/)) {
    if (!VIEW_CONTEXT_BLOCK.test(block)) continue;
    for (const match of block.matchAll(DOC_SECURITY_VIEW_REF)) {
      if (match[1]) ids.add(match[1]);
    }
  }
  return ids;
}

/** Ensures security-model.md and system-architecture.md stay aligned with the modeled view IDs. */
export function securityDocSyncProblems(
  snapshot: SecuritySnapshot,
  docs: readonly SecurityDoc[],
): string[] {
  return docs.flatMap(({ path, text }) => {
    const referenced = referencedViewIds(text);
    const missing = SECURITY_VIEW_IDS.filter((id) => !referenced.has(id)).map(
      (id) => `${path}: missing reference to security view \`${id}\``,
    );
    const unknown = [...referenced]
      .filter((id) => !snapshot.views.has(id))
      .map((id) => `${path}: references unknown security view \`${id}\``);
    return [...missing, ...unknown];
  });
}
