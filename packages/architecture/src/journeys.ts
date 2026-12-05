import { LikeC4 } from "likec4";
import { type ModelElement, metadataList } from "./model";
import { architectureDir } from "./workspace";

interface JourneyStep {
  source: string;
  target: string;
  label: string;
  notes: string;
}

export async function loadJourneySteps(): Promise<JourneyStep[][]> {
  const workspace = await LikeC4.fromWorkspace(architectureDir, {
    throwIfInvalid: true,
    logger: false,
  });
  const model = await workspace.computedModel();
  return [...model.views()]
    .filter((view) => view.isDynamicView() && /^6 Journeys(?:\/|$)/.test(view.folder.path))
    .map((view) =>
      [...view.edges()]
        .filter((edge) => edge.isStep())
        .map((edge) => ({
          source: edge.source.id,
          target: edge.target.id,
          label: edge.label ?? "",
          notes: edge.$edge.notes?.md ?? edge.$edge.notes?.txt ?? "",
        })),
    );
}

export function journeyProblems(
  elements: readonly ModelElement[],
  journeys: readonly (readonly JourneyStep[])[],
): string[] {
  const starters = new Set(journeys.map((steps) => steps[0]?.source));
  const steps = journeys.flat();
  const targets = new Set(steps.map(({ target }) => target));
  const text = steps.flatMap(({ label, notes }) => [label, notes]);
  return elements.flatMap((element) => [
    ...namedEntryProblems(element, "splitch.control-panel", "routes", text),
    ...namedEntryProblems(element, "splitch.cli", "commands", text),
    ...targetProblems(element, targets),
    ...starterProblems(element, starters),
  ]);
}

function namedEntryProblems(
  { fqn, metadata }: ModelElement,
  scope: string,
  key: "routes" | "commands",
  text: readonly string[],
): string[] {
  if (!fqn.startsWith(`${scope}.`)) return [];
  return metadataList(metadata, key)
    .filter((name) => !mentions(text, name, key))
    .map(
      (name) => `${fqn}: no journey step names ${key === "routes" ? "route" : "command"} "${name}"`,
    );
}

function mentions(text: readonly string[], name: string, key: "routes" | "commands"): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (key === "commands" && !name.includes(" ")) {
    // Words such as "use" name a CLI command only when presented as an invocation.
    const invocation = new RegExp(`\\bsplitch ${escaped}(?![\\w-])`);
    return text.some(
      (part) => part.trim() === name || part.includes(`\`${name}\``) || invocation.test(part),
    );
  }
  // Dots inside a route bind to its next token. A sentence's closing period is punctuation.
  const pattern = new RegExp(`(?<![\\w$\\[\\].-])${escaped}(?![\\w$\\[\\]-]|\\.[\\w$\\[])`);
  return text.some((part) => pattern.test(part));
}

function targetProblems({ fqn, metadata }: ModelElement, targets: ReadonlySet<string>): string[] {
  if (targets.has(fqn)) return [];
  if (fqn.startsWith("splitch.cli."))
    return [`${fqn}: no journey step targets this CLI command group`];
  if (fqn.startsWith("splitch.mcp-server.") && metadata.tools !== undefined) {
    return [`${fqn}: no journey step targets this MCP tool area`];
  }
  if (fqn.startsWith("splitch.marketing.") && metadata.routes !== undefined) {
    return [`${fqn}: no journey step reaches this Marketing route area`];
  }
  return [];
}

function starterProblems(
  { fqn, kind }: ModelElement,
  starters: ReadonlySet<string | undefined>,
): string[] {
  if (fqn.includes(".") || !["person", "agent"].includes(kind) || starters.has(fqn)) return [];
  return [`${fqn}: starts no journey`];
}
