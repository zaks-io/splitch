import { LikeC4 } from "likec4";
import type { Metadata, ModelElement, ModelRelationship } from "../model";

export interface GeneratorElement extends ModelElement {
  title: string;
}

export interface GeneratorRelationship extends ModelRelationship {
  title: string | null;
}

export async function loadGeneratorModel(sources: readonly string[]) {
  // Model files can refer to generated elements that are missing until this run completes.
  await using workspace = await LikeC4.fromSource(sources.join("\n"), {
    throwIfInvalid: false,
    printErrors: false,
    logger: false,
  });
  const model = await workspace.parsedModel();
  const elements: GeneratorElement[] = [...model.elements()].map((element) => ({
    fqn: element.id,
    kind: element.kind,
    title: element.title,
    metadata: element.getMetadata() as Metadata,
  }));
  const relationships: GeneratorRelationship[] = [...model.relationships()].map((relationship) => ({
    source: relationship.source.id,
    target: relationship.target.id,
    title: relationship.title,
    kind: relationship.kind ?? null,
    metadata: relationship.getMetadata() as Metadata,
  }));
  return { elements, relationships };
}
