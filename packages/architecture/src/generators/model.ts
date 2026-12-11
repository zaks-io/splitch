import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { LikeC4 } from "likec4";
import type { Metadata, ModelElement, ModelLink, ModelRelationship } from "../model";
import { architectureDir, repoRoot } from "../workspace";

export interface GeneratorElement extends ModelElement {
  title: string;
}

export interface GeneratorRelationship extends ModelRelationship {
  title: string | null;
}

export interface GeneratorSource {
  path: string;
  text: string;
}

const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:/i;
const REPOSITORY_BLOB = "https://github.com/zaks-io/splitch/blob/main/";
const LINK_LINE = /^(\s*link\s+)(\S+)(.*)$/gm;

function rebaseRelativeLinks(filePath: string, text: string): string {
  const baseDir = dirname(join(architectureDir, filePath));
  return text.replace(LINK_LINE, (_match, prefix: string, rawUrl: string, rest: string) => {
    if (ABSOLUTE_URL.test(rawUrl)) return `${prefix}${rawUrl}${rest}`;
    const hashIndex = rawUrl.indexOf("#");
    const pathPart = hashIndex === -1 ? rawUrl : rawUrl.slice(0, hashIndex);
    const fragment = hashIndex === -1 ? "" : rawUrl.slice(hashIndex);
    const resolvedUrl = pathToFileURL(resolve(baseDir, pathPart)).href + fragment;
    return `${prefix}${resolvedUrl}${rest}`;
  });
}

function resolveGeneratorLink(url: string): string | null {
  if (url.startsWith("file:")) return url;
  if (url.startsWith(REPOSITORY_BLOB)) {
    const pathname = new URL(url).pathname.slice(new URL(REPOSITORY_BLOB).pathname.length);
    return pathToFileURL(join(repoRoot, decodeURIComponent(pathname))).href;
  }
  return null;
}

export async function loadGeneratorModel(sources: readonly GeneratorSource[]) {
  // Model files can refer to generated elements that are missing until this run completes.
  const combined = sources.map(({ path, text }) => rebaseRelativeLinks(path, text)).join("\n");
  await using workspace = await LikeC4.fromSource(combined, {
    throwIfInvalid: false,
    printErrors: false,
    logger: false,
  });
  const model = await workspace.parsedModel();
  const links: ModelLink[] = [];
  const elements: GeneratorElement[] = [...model.elements()].map((element) => {
    for (const link of element.links) {
      links.push({
        owner: element.id,
        url: link.url,
        resolved: resolveGeneratorLink(link.url),
      });
    }
    return {
      fqn: element.id,
      kind: element.kind,
      title: element.title,
      metadata: element.getMetadata() as Metadata,
    };
  });
  const relationships: GeneratorRelationship[] = [...model.relationships()].map((relationship) => ({
    source: relationship.source.id,
    target: relationship.target.id,
    title: relationship.title,
    kind: relationship.kind ?? null,
    metadata: relationship.getMetadata() as Metadata,
  }));
  return { elements, relationships, links };
}
