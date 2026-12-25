import { writeFile } from "node:fs/promises";
import { appScope } from "@splitch/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appToken,
  NOW_ISO,
  OWNER,
  request,
} from "../../control-plane-api/src/flag-definition-test-harness.js";
import { runCli } from "./cli.js";
import { EXIT_OK } from "./exit-codes.js";
import { renderHelp } from "./help.js";
import {
  findFlagByKey,
  makeQuickstartHarness,
  type QuickstartHarness,
  quickstartOrigins,
  readConfigRollout,
  storedHarnessCredential,
} from "./quickstart-local-harness.js";
import { cleanupTempHomes, makeTempHome } from "./test-helpers.js";

const quickstartCreateArgs = [
  "flags",
  "create",
  "--json",
  "--key",
  "new-checkout",
  "--variants",
  "on,off",
  "--lifecycle-class",
  "release",
  "--owner",
  "checkout-team",
  "--expires-at",
  "2027-01-01T00:00:00Z",
] as const;

afterEach(async () => {
  await cleanupTempHomes();
});

// Scoped to this block, not the whole file: these tests drive a real
// CLI-to-control-plane lifecycle against the harness, so they are the only ones
// here whose honest runtime is near vitest's 5s default. They take ~1-3s
// locally but roughly 3x that on a contended CI runner, which is close enough
// to fail on scheduling alone. Every other suite in this package keeps the
// default, where a 5s overrun really does mean something hung.
describe("quickstart local control-plane lifecycle", { timeout: 60_000 }, () => {
  let harness: QuickstartHarness;

  beforeEach(async () => {
    harness = await makeQuickstartHarness();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it("executes create, configure dev, promote prod, and verify prod from the quickstart sequence", async () => {
    const { credentialPath } = await makeTempHome();
    await writeFile(credentialPath, `${JSON.stringify(storedHarnessCredential(harness))}\n`);
    const cliOptions = {
      credentialPath,
      fetch: harness.routingFetch,
      platformTarget: "local" as const,
      controlPlaneBaseUrl: quickstartOrigins.controlPlaneBaseUrl,
      evaluationBaseUrl: quickstartOrigins.evaluationBaseUrl,
    };

    const createCode = await runCli([...quickstartCreateArgs, "--app", harness.appId], cliOptions);
    expect(createCode).toBe(EXIT_OK);

    const flag = await findFlagByKey(harness, "new-checkout");

    const configureCode = await runCli(
      [
        "flag-config",
        "update",
        "--json",
        "--app",
        harness.appId,
        "--env",
        harness.devEnvironmentId,
        flag.id,
        "--enabled",
        "true",
        "--body-json",
        JSON.stringify({ availableVariantNames: ["on", "off"] }),
      ],
      cliOptions,
    );
    expect(configureCode).toBe(EXIT_OK);

    const promoteCode = await runCli(
      [
        "flags",
        "promote",
        "--json",
        "--confirm",
        "--app",
        harness.appId,
        "--env",
        harness.prodEnvironmentId,
        flag.id,
        "--from-environment-id",
        harness.devEnvironmentId,
      ],
      cliOptions,
    );
    expect(promoteCode).toBe(EXIT_OK);

    const verifyCode = await runCli(
      [
        "flags",
        "verify",
        "--json",
        "--app",
        harness.appId,
        "--env",
        harness.prodEnvironmentId,
        "new-checkout",
        "--targeting-key",
        "test-user-1",
      ],
      cliOptions,
    );
    expect(verifyCode).toBe(EXIT_OK);
  });

  it("creates every Metric from the printed commands on a seeded App", async () => {
    await createMetricsFromHelp(harness);
  });

  it("sets and widens the documented baseline rollout, keeping the server-minted salt", async () => {
    const { credentialPath } = await makeTempHome();
    await writeFile(credentialPath, `${JSON.stringify(storedHarnessCredential(harness))}\n`);
    const cliOptions = {
      credentialPath,
      fetch: harness.routingFetch,
      platformTarget: "local" as const,
      controlPlaneBaseUrl: quickstartOrigins.controlPlaneBaseUrl,
      evaluationBaseUrl: quickstartOrigins.evaluationBaseUrl,
    };

    const createCode = await runCli([...quickstartCreateArgs, "--app", harness.appId], cliOptions);
    expect(createCode).toBe(EXIT_OK);
    const flag = await findFlagByKey(harness, "new-checkout");

    const rollout = async (percentage: string) => {
      const code = await runCli(
        [
          "flag-config",
          "update",
          "--json",
          "--app",
          harness.appId,
          "--env",
          harness.devEnvironmentId,
          flag.id,
          "--rollout",
          percentage,
        ],
        cliOptions,
      );
      expect(code).toBe(EXIT_OK);
      return await readConfigRollout(harness, flag.id, harness.devEnvironmentId);
    };

    const minted = await rollout("10");
    expect(minted).toMatchObject({ percentage: 10, salt: expect.any(String) });

    // The quickstart promises widening is safe; that promise is only true if the
    // salt survives, so assert it here rather than trusting the prose.
    expect(await rollout("25")).toEqual({ percentage: 25, salt: minted?.salt });
  });
});

async function createMetricsFromHelp(harness: QuickstartHarness) {
  const appId = "app_1";
  await seedMetricExamples(harness, appId);
  const { credentialPath } = await makeTempHome();
  const accessToken = await appToken(harness.flagHarness, appId);
  const credential = storedHarnessCredential({ ...harness, appId, accessToken });
  await writeFile(credentialPath, JSON.stringify(credential));

  const help = renderHelp(["metrics", "create", "--help"]);
  if (!help) throw new Error("Missing metrics create help");
  const commands = [
    ...help.matchAll(/^ {2}splitch metrics create --body-json '([^']+)' --json$/gm),
  ];
  expect(commands).toHaveLength(5);
  const firstBody = commands[0]?.[1];
  expect(help).toContain(`Example arguments: ${firstBody}`);
  expect(help).toContain(`  Example:\n    ${firstBody}`);
  expect(help).toMatch(/eventDefinitionId +required for binomial, count, revenue, retention/);
  for (const [, body] of commands) {
    if (!body) throw new Error("Missing Metric command body");
    const example = JSON.parse(body);
    for (const key of Object.keys(example)) {
      if (["appId", "name", "key", "kind"].includes(key)) continue;
      const incomplete = { ...example };
      delete incomplete[key];
      const rejected = await request(
        harness.flagHarness,
        "POST",
        `/apps/${appId}/metrics`,
        accessToken,
        incomplete,
      );
      expect(rejected.status, `${example.kind} without ${key}`).toBe(400);
      expect(await rejected.json()).toMatchObject({ code: "VALIDATION_ERROR" });
    }
    const exit = await runCli(["metrics", "create", "--body-json", body, "--json"], {
      credentialPath,
      env: { SPLITCH_APP: appId },
      fetch: harness.routingFetch,
      platformTarget: "local",
      ...quickstartOrigins,
    });
    expect(exit, body).toBe(EXIT_OK);
  }
  const metrics = await harness.repo.experiments.metrics.findMany(appScope(appId));
  expect(
    metrics
      .filter(({ id }) => !["metric_1", "metric_2"].includes(id))
      .map(({ kind }) => kind)
      .sort(),
  ).toEqual(["binomial", "count", "ratio", "retention", "revenue"]);
}

async function seedMetricExamples({ repo, orgId }: QuickstartHarness, appId: string) {
  const scope = appScope(appId);
  await repo.identity.createApp({
    id: appId,
    organizationId: orgId,
    key: "store",
    name: "Store",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  });
  await repo.identity.createAppMembership(scope, {
    userId: OWNER,
    role: "owner",
    createdAt: NOW_ISO,
  });
  const eventDefinitionId = "event_definition_1";
  await repo.eventDefinitions.definitions.insert(scope, {
    id: eventDefinitionId,
    appId,
    name: "purchase",
    displayName: "Purchase",
    family: "metric",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  });
  const numberField = { type: "number", required: true, minimum: 0, maximum: 10000 };
  await repo.eventDefinitions.publish(
    scope,
    {
      id: "version_1",
      appId,
      eventDefinitionId,
      version: 1,
      schemaHash: "example",
      entityType: "user",
      fields: JSON.stringify([
        { ...numberField, name: "quantity", numberKind: "count" },
        { ...numberField, name: "amount", numberKind: "amount" },
      ]),
      dimensions: "[]",
      publishedAt: NOW_ISO,
    },
    NOW_ISO,
    OWNER,
  );
  for (const id of ["metric_1", "metric_2"]) {
    await repo.experiments.metrics.insert(scope, {
      id,
      appId,
      name: id,
      key: id,
      kind: "binomial",
      eventDefinitionId,
      createdAt: NOW_ISO,
    });
  }
}
