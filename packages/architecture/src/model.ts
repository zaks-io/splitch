import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LikeC4 } from "likec4";
import { architectureDir, repoRoot } from "./workspace";

export type Metadata = Readonly<Record<string, string | readonly string[]>>;

export interface ModelLink {
  owner: string;
  url: string;
  /** Absolute file URL for checkout-relative links and links to this repository on GitHub. */
  resolved: string | null;
}

export interface ModelElement {
  fqn: string;
  kind: string;
  title?: string;
  metadata: Metadata;
  /** Fixtures that don't exercise tags may leave this out. */
  tags?: readonly string[];
}

export interface ModelRelationship {
  source: string;
  target: string;
  kind: string | null;
  metadata: Metadata;
}

export interface ModelFlowStep {
  source: string;
  target: string;
  label: string;
  /** Step notes as Markdown, empty when the step has none. */
  notes: string;
  response: boolean;
}

/** A dynamic view's steps in order, without flow-control blocks. */
interface ModelFlow {
  id: string;
  steps: ModelFlowStep[];
}

/** Plain data copied out of the LikeC4 model, so checks are pure functions tests can feed. */
export interface ModelSnapshot {
  elements: ModelElement[];
  relationships: ModelRelationship[];
  links: ModelLink[];
  /** Dynamic views in the "5 Flows" folder. */
  flows: ModelFlow[];
  /** Dynamic views in the "6 Journeys" folder. */
  journeys: ModelFlow[];
  /** Scoped element views, which the viewer opens when someone drills into their element. */
  scopedViews: ModelScopedView[];
}

interface ModelScopedView {
  /** The element the view opens. */
  of: string;
  /** Every element the view shows. */
  nodes: string[];
  /** How many relationships the view draws. */
  edges: number;
}

interface DynamicView {
  readonly id: string;
  readonly edges: ReadonlyArray<{
    readonly source: string;
    readonly target: string;
    readonly label?: string | null;
    readonly notes?: { readonly md?: string; readonly txt?: string } | null;
    readonly dir?: string;
  }>;
}

/** LikeC4 computes one edge per step, in order, including the steps inside flow-control blocks. */
function dynamicFlow(view: DynamicView): ModelFlow {
  const steps = view.edges.map(({ source, target, label, notes, dir }) => ({
    source,
    target,
    label: label ?? "",
    notes: notes?.md ?? notes?.txt ?? "",
    response: dir === "back",
  }));
  return { id: String(view.id), steps };
}

export async function loadModel(directory = architectureDir): Promise<ModelSnapshot> {
  const workspace = await LikeC4.fromWorkspace(directory, {
    throwIfInvalid: true,
    logger: false,
  });
  const model = await workspace.computedModel();
  const links: ModelLink[] = [];
  // LikeC4 gives a link outside the workspace as a file URL and one inside it as a path
  // relative to the workspace root; both become file URLs so the link checks see every file.
  const repository = new URL("https://github.com/zaks-io/splitch/blob/main/");
  const resolve = (url: string, relative: string | undefined) => {
    if (url.startsWith(repository.href)) {
      const path = new URL(url).pathname.slice(repository.pathname.length);
      return pathToFileURL(join(repoRoot, decodeURIComponent(path))).href;
    }
    if (relative === undefined) return null;
    return URL.canParse(relative) ? relative : pathToFileURL(join(directory, relative)).href;
  };
  const collect = (owner: string, found: ReadonlyArray<{ url: string; relative?: string }>) => {
    for (const link of found)
      links.push({ owner, url: link.url, resolved: resolve(link.url, link.relative) });
  };
  const elements = [...model.elements()].map((element) => {
    collect(element.id, element.links);
    return {
      fqn: element.id,
      kind: element.kind,
      title: element.title,
      metadata: element.getMetadata() as Metadata,
      tags: [...element.tags],
    };
  });
  const relationships = [...model.relationships()].map((relationship) => {
    const label = `${relationship.source.id} -> ${relationship.target.id}`;
    collect(label, relationship.links);
    return {
      source: relationship.source.id,
      target: relationship.target.id,
      kind: relationship.kind ?? null,
      metadata: relationship.getMetadata() as Metadata,
    };
  });
  // Deployment nodes, instances, and their relationships carry links of their own.
  for (const element of model.deployment.elements()) collect(element.id, element.links);
  for (const relationship of model.deployment.relationships()) {
    collect(`${relationship.source.id} -> ${relationship.target.id}`, relationship.links);
  }
  const views = [...model.views()];
  for (const view of views) collect(`view ${view.id}`, view.links);
  const dynamicIn = (folder: string) =>
    views.flatMap((view) =>
      view.isDynamicView() && view.viewPath.startsWith(folder) ? [dynamicFlow(view.$view)] : [],
    );
  return {
    elements,
    relationships,
    links,
    flows: dynamicIn("5 Flows/"),
    journeys: dynamicIn("6 Journeys/"),
    scopedViews: views.flatMap((view) =>
      view.isScopedElementView()
        ? [
            {
              of: view.viewOf.id,
              nodes: view.$view.nodes.map(({ id }) => String(id)),
              edges: view.$view.edges.length,
            },
          ]
        : [],
    ),
  };
}

export function metadataList(metadata: Metadata, key: string): string[] {
  const value = metadata[key];
  if (value === undefined) return [];
  return typeof value === "string" ? [value] : [...value];
}

export function metadataValue(metadata: Metadata, key: string): string | null {
  const value = metadata[key];
  if (value === undefined) return null;
  if (typeof value !== "string") throw new Error(`metadata ${key} must be a single value`);
  return value;
}

/** True when `fqn` is `ancestor` or nested inside it. */
export function within(fqn: string, ancestor: string): boolean {
  return fqn === ancestor || fqn.startsWith(`${ancestor}.`);
}

export const parentOf = (fqn: string) => fqn.slice(0, fqn.lastIndexOf("."));

/** One contract module on a public API. Client operation traces use the public address. */
export function isRouteModule(fqn: string): boolean {
  return /\.public-door\.routes-[^.]+$/.test(fqn);
}
