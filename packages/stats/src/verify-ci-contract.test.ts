import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// @splitch/sdk#test:consumer-smoke is cache:false (it packs and installs the
// real tarball), so it re-billed every PR run. It lives in nightly-verify now.
const expectedVerifyCi =
  "pnpm audit --audit-level=high && VITEST_MAX_WORKERS=${VITEST_MAX_WORKERS:-2} turbo run //#depcruise //#knip //#format:check //#spec:lint //#docs:lint //#check:cli-mcp-parity //#check:request-contract-compat //#test:scripts lint typecheck test test:connect-snippet stats:golden stats:property build size:check";

const packageJsonUrl = new URL("../../../package.json", import.meta.url);
const statsPackageJsonUrl = new URL("../package.json", import.meta.url);

describe("root stats gate wiring", () => {
  const rootPackageJson = JSON.parse(readFileSync(packageJsonUrl, "utf8")) as {
    scripts: Record<string, string>;
  };

  it("keeps verify:ci on the asserted stats gate string", () => {
    expect(rootPackageJson.scripts["verify:ci"]).toBe(expectedVerifyCi);
  });

  it("exposes root stats and spec lint scripts used by verify:ci", () => {
    expect(rootPackageJson.scripts["spec:lint"]).toBe("node scripts/spec-lint.mjs");
    expect(rootPackageJson.scripts["docs:lint"]).toBe("node scripts/docs-link-lint.mjs");
    expect(rootPackageJson.scripts["stats:audit"]).toBe(
      "VITEST_MAX_WORKERS=2 turbo run stats:audit",
    );
    expect(rootPackageJson.scripts["stats:golden"]).toBe(
      "VITEST_MAX_WORKERS=2 turbo run stats:golden",
    );
    expect(rootPackageJson.scripts["stats:property"]).toBe(
      "VITEST_MAX_WORKERS=2 turbo run stats:property",
    );
    expect(rootPackageJson.scripts["stats:simulation"]).toBe("turbo run stats:simulation");
  });

  // stats:audit runs on demand, so CI's only hold on the audit sources is that
  // they still type-check. Losing this project reference would let a contract
  // change rot the suite silently until someone next runs it by hand.
  it("type-checks the audit sources even though the suite runs on demand", () => {
    const statsPackageJson = JSON.parse(readFileSync(statsPackageJsonUrl, "utf8")) as {
      scripts: Record<string, string>;
    };

    expect(statsPackageJson.scripts.typecheck).toContain("tsconfig.audit.json");
  });
});
