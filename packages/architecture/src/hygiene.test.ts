import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { brokenLinks, handWrittenSources, reservedTermProblems, uncachedLinks } from "./hygiene";
import { loadModel } from "./model";
import { architectureDir } from "./workspace";

function testInputs(): string[] {
  const turbo = JSON.parse(readFileSync(join(architectureDir, "../../turbo.json"), "utf8"));
  const inputs = turbo.tasks["@splitch/architecture#test"]?.inputs;
  if (!Array.isArray(inputs))
    throw new Error("turbo.json has no inputs for @splitch/architecture#test");
  return inputs;
}

describe("model hygiene", () => {
  it("resolves every relative link to a file in the repo", async () => {
    const { links } = await loadModel();
    expect(links.length).toBeGreaterThan(20);
    expect(brokenLinks(links)).toEqual([]);
  });

  it("checks links declared on deployment nodes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "splitch-deployment-links-"));
    try {
      writeFileSync(
        join(directory, "model.c4"),
        [
          "specification {",
          "  element system",
          "  deploymentNode environment",
          "}",
          'model { app = system "App" }',
          "deployment {",
          '  environment production "Production" {',
          "    link ./runbook.md",
          "    app = instanceOf app",
          "  }",
          "}",
        ].join("\n"),
      );
      const { links } = await loadModel(directory);
      expect(brokenLinks(links)).toEqual([
        expect.stringMatching(/^production: link \.\/runbook\.md points at missing .*runbook\.md$/),
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reports a relative link to a missing file", () => {
    const resolved = new URL("../../../docs/adr/9999-missing.md", import.meta.url).href;
    expect(
      brokenLinks([{ owner: "splitch.d1", url: "../docs/adr/9999-missing.md", resolved }]),
    ).toEqual([
      "splitch.d1: link ../docs/adr/9999-missing.md points at missing docs/adr/9999-missing.md",
    ]);
  });

  it("keeps every linked file inside the test task's turbo inputs", async () => {
    const { links } = await loadModel();
    expect(uncachedLinks(links, testInputs())).toEqual([]);
  });

  it("reports a linked file no turbo input covers", () => {
    const resolved = new URL("../../../apps/cli/CONTEXT.md", import.meta.url).href;
    expect(
      uncachedLinks(
        [{ owner: "splitch.cli", url: "../apps/cli/CONTEXT.md", resolved }],
        ["$TURBO_DEFAULT$", "$TURBO_ROOT$/apps/*/src/**"],
      ),
    ).toEqual([
      "splitch.cli: link ../apps/cli/CONTEXT.md reaches apps/cli/CONTEXT.md, which no turbo input for the test covers",
    ]);
  });

  it("reports a linked file a negated turbo input excludes", () => {
    const resolved = new URL("../../../apps/cli/CONTEXT.md", import.meta.url).href;
    expect(
      uncachedLinks(
        [{ owner: "splitch.cli", url: "../apps/cli/CONTEXT.md", resolved }],
        ["$TURBO_ROOT$/apps/*/CONTEXT.md", "!$TURBO_ROOT$/apps/cli/CONTEXT.md"],
      ),
    ).toEqual([
      "splitch.cli: link ../apps/cli/CONTEXT.md reaches apps/cli/CONTEXT.md, which no turbo input for the test covers",
    ]);
  });

  it("uses the glossary's terms in hand-written sources", () => {
    expect(handWrittenSources().length).toBeGreaterThan(10);
    expect(reservedTermProblems(handWrittenSources())).toEqual([]);
  });

  it("reports reserved language, allowing publish only for Event Definition Versions", () => {
    const problems = reservedTermProblems([
      {
        path: "model/x.c4",
        text: 'a = component "Publishes the Run"\nb = component "Publishes an Event Definition Version"',
      },
      { path: "model/y.c4", text: 'c = component "Picks the treatment arm per tenant"' },
    ]);
    expect(problems).toEqual([
      'model/x.c4:1: "Publishes" is reserved language, use Start, End, Conclude, or Promote; publish is only for Event Definition Versions',
      'model/y.c4:1: "tenant" is reserved language, use App or Organization',
      'model/y.c4:1: "arm" is reserved language, use Variant',
    ]);
  });
});
