import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { EXIT_API, EXIT_OK } from "./exit-codes.js";
import { FakeCliTransport, flagListPage, flagRecord, storedCredential } from "./test-fixtures.js";
import { cleanupTempHomes, makeTempHome } from "./test-helpers.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupTempHomes();
});

const hydratedFlag = {
  ...flagRecord,
  configurations: [
    {
      environmentId: "env_dev",
      enabled: true,
      availableVariantNames: ["on"],
      targetingRules: [],
      rollout: { percentage: 25, salt: "dev-salt" },
      experiment: null,
    },
    {
      environmentId: "env_prod",
      enabled: false,
      availableVariantNames: ["on"],
      targetingRules: [
        {
          id: "rule_enterprise",
          flagId: flagRecord.id,
          priority: 0,
          conditions: [{ attribute: "plan", operator: "eq", value: "enterprise" }],
          variantId: "var_on",
        },
      ],
      rollout: null,
      experiment: { id: "exp_checkout", key: "checkout-copy" },
    },
  ],
};

const hydratedPage = { ...flagListPage, items: [hydratedFlag] };

async function credentialPath(): Promise<string> {
  const home = await makeTempHome();
  await writeFile(home.credentialPath, `${JSON.stringify(storedCredential())}\n`);
  return home.credentialPath;
}

async function selectedScope() {
  const home = await makeTempHome();
  await writeFile(home.credentialPath, `${JSON.stringify(storedCredential())}\n`);
  await writeFile(
    join(home.dir, "splitch.json"),
    `${JSON.stringify({ version: 1, app: "app_1", environment: "env_dev" })}\n`,
  );
  return home;
}

describe("hydrated Flag reads", () => {
  it("omits envs when --env is absent, even when active config selects an Environment", async () => {
    const scope = await selectedScope();
    const transport = new FakeCliTransport([
      {
        match: (request) => {
          const url = new URL(request.url);
          return url.searchParams.get("include") === "config" && !url.searchParams.has("envs");
        },
        status: 200,
        body: hydratedPage,
      },
    ]);

    const code = await runCli(["flags", "list", "--json"], {
      ...scope,
      cwd: scope.dir,
      fetch: transport.fetch,
    });

    expect(code).toBe(EXIT_OK);
    expect(transport.requests.filter((request) => request.url.includes("/flags"))).toHaveLength(1);
  });

  it("fails loudly when a hydrated response omits Configurations", async () => {
    const credentials = await credentialPath();
    const transport = new FakeCliTransport([
      { match: (request) => request.url.includes("/flags"), status: 200, body: flagListPage },
    ]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const code = await runCli(["flags", "list", "--app", "app_1"], {
      credentialPath: credentials,
      fetch: transport.fetch,
    });

    expect(code).toBe(EXIT_API);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("server returned an unhydrated response"),
    );
  });
});

describe("flags list --summary", () => {
  it("returns the curated server-contract error for a malformed summary envelope", async () => {
    const credentials = await credentialPath();
    const transport = new FakeCliTransport([
      {
        match: (request) => !new URL(request.url).searchParams.has("include"),
        status: 200,
        body: hydratedPage,
      },
    ]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const code = await runCli(["flags", "list", "--app", "app_1", "--summary"], {
      credentialPath: credentials,
      fetch: transport.fetch,
    });

    expect(code).toBe(EXIT_API);
    expect(error.mock.calls.join(" ")).toContain("INTERNAL_SERVER_ERROR");
    expect(error.mock.calls.join(" ")).toContain("compact Flag summary");
    expect(error.mock.calls.join(" ")).not.toContain("invalid_type");
  });
});
