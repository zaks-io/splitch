import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Rgb = readonly [number, number, number];

interface Palette {
  elements: { fill: string; hiContrast: string; loContrast: string };
  relationships: { label: string; labelBg: string };
}

interface Likec4Config {
  styles: { theme: { colors: Record<string, Palette> } };
}

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

const config = JSON.parse(read("../../likec4.config.json")) as Likec4Config;
const palettes = Object.entries(config.styles.theme.colors);
const likec4Css = read("../../node_modules/likec4/dist/app/render-view-client.css");

/** LikeC4 dims each technology line with opacity over the fill behind it. */
const ELEMENT_TECHNOLOGY_OPACITY = 0.92;
const LABEL_TECHNOLOGY_OPACITY = 0.75;

/** The declarations of LikeC4's first rule whose selector ends with `selector`. */
function declarations(selector: string): string {
  const start = likec4Css.indexOf(`${selector}{`);
  if (start === -1) throw new Error(`LikeC4's stylesheet has no rule for ${selector}`);
  return likec4Css.slice(start + selector.length + 1, likec4Css.indexOf("}", start));
}

function rgb(hex: string): Rgb {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (match === null) throw new Error(`expected a #RRGGBB color, got ${hex}`);
  const channel = (pair: string | undefined) => Number.parseInt(pair ?? "", 16) / 255;
  return [channel(match[1]), channel(match[2]), channel(match[3])];
}

/** `top` at `alpha` over `bottom`, mixed in sRGB as browsers apply opacity. */
function over([r, g, b]: Rgb, [br, bg, bb]: Rgb, alpha: number): Rgb {
  const mix = (top: number, bottom: number) => alpha * top + (1 - alpha) * bottom;
  return [mix(r, br), mix(g, bg), mix(b, bb)];
}

function luminance([r, g, b]: Rgb): number {
  const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** The WCAG 2 contrast ratio. */
function contrast(a: Rgb, b: Rgb): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

describe("diagram palette", () => {
  it("is drawn the way this test measures it", () => {
    expect(declarations(".likec4-element-node-data [data-likec4-node-technology]")).toContain(
      "opacity:.92",
    );
    expect(declarations(".likec4-edge-label .likec4-edge-label__technology")).toContain(
      "opacity:var(--opacity-0\\.75)",
    );
    // brand.css points these at the configured label colors, opaque and unblended.
    expect(declarations(".likec4-edge-label")).toMatch(
      /background:var\(--xy-edge-label-background-color\);.*color:var\(--xy-edge-label-color\)/,
    );
  });

  it.each(palettes)("keeps %s text at 4.5:1 or better", (_, { elements, relationships }) => {
    const fill = rgb(elements.fill);
    const labelBg = rgb(relationships.labelBg);
    const pairs: Record<string, [Rgb, Rgb]> = {
      title: [rgb(elements.hiContrast), fill],
      description: [rgb(elements.loContrast), fill],
      technology: [over(rgb(elements.loContrast), fill, ELEMENT_TECHNOLOGY_OPACITY), fill],
      "relationship label": [rgb(relationships.label), labelBg],
      "relationship technology": [
        over(rgb(relationships.label), labelBg, LABEL_TECHNOLOGY_OPACITY),
        labelBg,
      ],
    };

    const failing = Object.entries(pairs).flatMap(([text, [fg, bg]]) => {
      const ratio = contrast(fg, bg);
      return ratio < 4.5 ? [`${text} ${ratio.toFixed(2)}`] : [];
    });
    expect(failing).toEqual([]);
  });
});
