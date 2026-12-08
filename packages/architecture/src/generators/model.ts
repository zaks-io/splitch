import { LikeC4 } from "likec4";
import type { Metadata, ModelElement } from "../model";

export interface GeneratorElement extends ModelElement {
  title: string;
}

export async function loadGeneratorElements(
  sources: readonly string[],
): Promise<GeneratorElement[]> {
  // Model files can refer to generated elements that are missing until this run completes.
  await using workspace = await LikeC4.fromSource(sources.join("\n"), {
    throwIfInvalid: false,
    printErrors: false,
    logger: false,
  });
  const model = await workspace.parsedModel();
  return [...model.elements()].map((element) => ({
    fqn: element.id,
    kind: element.kind,
    title: element.title,
    metadata: element.getMetadata() as Metadata,
  }));
}
