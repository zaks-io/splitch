import { describe, expect, it } from "vitest";
import { brandHtml } from "./brand-html";

const likec4Html = `<!DOCTYPE html>
<html lang="en-US">
  <head>
    <link rel="icon" type="image/svg+xml" href="./assets/favicon-CeB0sGK2.svg">
    <title>LikeC4</title>
  </head>
</html>`;

describe("brandHtml", () => {
  it("swaps LikeC4's icon and title for splitch's", () => {
    const { html, replacedIcon } = brandHtml(likec4Html, "splitch architecture");

    expect(replacedIcon).toBe("assets/favicon-CeB0sGK2.svg");
    expect(html).toContain('<link rel="icon" href="./favicon.ico" sizes="32x32">');
    expect(html).toContain('<link rel="apple-touch-icon" href="./apple-touch-icon.png">');
    expect(html).toContain("<title>splitch architecture</title>");
    expect(html).not.toContain("LikeC4");
    expect(html).not.toContain("favicon-CeB0sGK2.svg");
  });

  it("fails when LikeC4's HTML no longer has the tags it replaces", () => {
    expect(() => brandHtml("<html><title>LikeC4</title></html>", "splitch")).toThrow(
      "expected one icon link in LikeC4's HTML, found 0",
    );
    expect(() =>
      brandHtml(likec4Html.replace("<title>LikeC4</title>", ""), "splitch architecture"),
    ).toThrow("expected one title in LikeC4's HTML, found 0");
  });
});
