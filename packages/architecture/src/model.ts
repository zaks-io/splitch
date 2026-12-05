import { LikeC4 } from "likec4";
import { dynamicViewFlow } from "likec4/core/types";
import { architectureDir } from "./workspace";

export type Metadata = Readonly<Record<string, string | readonly string[]>>;

export interface ModelLink {
  owner: string;
  url: string;
  /** Absolute `file:` URL LikeC4 resolved from a relative link, relative to the source file. */
  resolved: string | null;
}

export interface ModelElement {
  fqn: string;
  kind: string;
  metadata: Metadata;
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
  response: boolean;
}

interface ModelFlow {
  id: string;
  steps: ModelFlowStep[];
}

/** Plain data copied out of the LikeC4 model, so checks are pure functions tests can feed. */
export interface ModelSnapshot {
  elements: ModelElement[];
  relationships: ModelRelationship[];
  links: ModelLink[];
  flows: ModelFlow[];
}

export async function loadModel(): Promise<ModelSnapshot> {
  const workspace = await LikeC4.fromWorkspace(architectureDir, {
    throwIfInvalid: true,
    logger: false,
  });
  const model = await workspace.computedModel();
  const links: ModelLink[] = [];
  const collect = (owner: string, found: ReadonlyArray<{ url: string; relative?: string }>) => {
    for (const link of found) links.push({ owner, url: link.url, resolved: link.relative ?? null });
  };
  const elements = [...model.elements()].map((element) => {
    collect(element.id, element.links);
    return { fqn: element.id, kind: element.kind, metadata: element.getMetadata() as Metadata };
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
  const flows: ModelFlow[] = [];
  for (const view of model.views()) {
    collect(`view ${view.id}`, view.links);
    if (!view.isDynamicView() || !view.viewPath.startsWith("5 Flows/")) continue;
    const flow = dynamicViewFlow(view.$view);
    const stepIds = new Set<string>(flow.paths.filter((path) => flow.isStep(path)));
    const steps = view.$view.edges
      .filter((edge) => stepIds.has(edge.id))
      .map(({ source, target, label, dir }) => ({
        source,
        target,
        label: label ?? "",
        response: dir === "back",
      }));
    flows.push({ id: view.id, steps });
  }
  return { elements, relationships, links, flows };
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
