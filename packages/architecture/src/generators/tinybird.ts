import { cell, counted, generatedHeader, identifier, markdown, quoted } from "../c4";
import type { Generator } from "./generator";
import { loadTinybirdProject, type TinybirdProject } from "./tinybird-source";

const parent = "splitch.tinybird";
const source = "infra/tinybird";
const pipeLabels = {
  ENDPOINT: "Endpoint pipe",
  INTERNAL: "Internal query pipe",
  MATERIALIZED: "Materialization pipe",
  COPY: "Copy pipe",
} as const;

const engineLabels: Record<string, string> = {
  ENGINE: "Engine",
  ENGINE_SORTING_KEY: "Sorting key",
  ENGINE_PARTITION_KEY: "Partition key",
  ENGINE_PRIMARY_KEY: "Primary key",
  ENGINE_TTL: "TTL",
};

function description(text: string): string[] {
  const block = text.match(/^DESCRIPTION (.+)\n((?:[ \t]+[^\n]+\n)*)/m);
  if (!block) return [];
  return [
    block[1] === ">" ? (block[2] as string).trim().replace(/\s+/g, " ") : (block[1] as string),
    "",
  ];
}

function renderDatasource({
  name,
  path,
  text,
  columns,
  engine,
}: TinybirdProject["datasources"][number]) {
  const [sentence] = description(text);
  const summary =
    sentence !== undefined && sentence.length <= 150 ? sentence : counted(columns.length, "column");
  const lines = [
    ...description(text),
    "| Column | Type |",
    "| --- | --- |",
    ...columns.map((column) => `| ${cell(column.name)} | ${cell(column.type)} |`),
    "",
    ...engine.map(({ name, value }) => `- ${engineLabels[name] ?? name} \`${value}\``),
  ];
  return [
    `    ${identifier(name)} = datasource ${quoted(name)} {`,
    "      #generated",
    `      summary ${quoted(summary)}`,
    `      description ${markdown(lines, "      ")}`,
    `      link ../../../../${path} "Datasource definition"`,
    "    }",
  ];
}

function renderPipe({ name, path, text, type, mode }: TinybirdProject["pipes"][number]) {
  const lines = [...description(text), `${pipeLabels[type]}${mode ? ` (${mode})` : ""}.`];
  return [
    `    ${identifier(name)} = pipe ${quoted(name)} {`,
    "      #generated",
    `      description ${markdown(lines, "      ")}`,
    `      metadata { pipeType ${quoted(type)} }`,
    `      link ../../../../${path} "Pipe definition"`,
    "    }",
  ];
}

function renderLineage({ name, inputs, target, mode }: TinybirdProject["pipes"][number]) {
  const edges = inputs.map((input) => `  ${parent}.${input} -[feeds]-> ${parent}.${name} "Input"`);
  if (target)
    edges.push(
      `  ${parent}.${name} -[feeds]-> ${parent}.${target} "${mode === "replace" ? "Replace" : "Append"}"`,
    );
  return edges;
}

export const tinybirdGenerator: Generator = {
  output: "model/data/tinybird.gen.c4",
  render() {
    const { datasources, pipes } = loadTinybirdProject();
    return [
      generatedHeader(source),
      "model {",
      `  extend ${parent} {`,
      ...datasources.flatMap(renderDatasource),
      ...pipes.flatMap(renderPipe),
      "  }",
      "",
      ...pipes.flatMap(renderLineage),
      "}",
      "",
    ].join("\n");
  },
};

export const tinybirdViewsGenerator: Generator = {
  output: "model/views/data/tinybird.gen.c4",
  render() {
    return [
      generatedHeader(source),
      'views "4 Data / Tinybird" {',
      `  view tinybird-lineage of ${parent} {`,
      '    title "Tinybird lineage"',
      `    include ${parent}.*`,
      "    autoLayout LeftRight",
      "  }",
      "",
      `  view tinybird-exposure-dedup of ${parent} {`,
      '    title "First-touch Exposure deduplication"',
      `    include -> ${parent}.cp_deduped_exposures ->`,
      `    include -> ${parent}.serve_deduped_exposures ->`,
      "    autoLayout LeftRight",
      "  }",
      "",
      `  view tinybird-metric-event-dedup of ${parent} {`,
      '    title "Metric Event deduplication"',
      `    include -> ${parent}.deduped_metric_events_state ->`,
      `    include -> ${parent}.serve_deduped_metric_events ->`,
      "    autoLayout LeftRight",
      "  }",
      "",
      "  view tinybird-worker-access {",
      '    title "Tinybird Worker access"',
      `    include splitch.analysis-api.* -> ${parent}.*`,
      `    include splitch.control-plane-api.* -> ${parent}.*`,
      `    include splitch.event-ingest-api.* -> ${parent}.*`,
      // Deletion jobs write the workspace itself, naming their datasources in metadata.
      `    include splitch.analysis-api.* -> ${parent}`,
      `    include splitch.control-plane-api.* -> ${parent}`,
      `    include splitch.event-ingest-api.* -> ${parent}`,
      "    exclude * -> * where kind is feeds",
      "    autoLayout LeftRight",
      "  }",
      "}",
      "",
    ].join("\n");
  },
};
