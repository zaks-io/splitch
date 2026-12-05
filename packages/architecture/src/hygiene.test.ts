import { describe, expect, it } from "vitest";
import { brokenLinks, handWrittenSources, reservedTermProblems } from "./hygiene";
import { loadModel } from "./model";

describe("model hygiene", () => {
  it("resolves every relative link to a file in the repo", async () => {
    const { links } = await loadModel();
    expect(links.length).toBeGreaterThan(20);
    expect(brokenLinks(links)).toEqual([]);
  });

  it("reports a relative link to a missing file", () => {
    const resolved = new URL("../../../docs/adr/9999-missing.md", import.meta.url).href;
    expect(
      brokenLinks([{ owner: "splitch.d1", url: "../docs/adr/9999-missing.md", resolved }]),
    ).toEqual([
      "splitch.d1: link ../docs/adr/9999-missing.md points at missing docs/adr/9999-missing.md",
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
