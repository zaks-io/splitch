import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generatedPaths, writeState } from "./cloudflare-files";
import {
  WRANGLER_ENVIRONMENTS_CONFIG as APP_CONFIG,
  appConfig,
  appWithConfig,
  INSTALLATION_STATUS,
  RecordingRunner,
  recordedState,
  runCloudflare,
  setupCloudflare,
  wranglerTypesConfigs,
} from "./cloudflare-test-fixtures";
import { executeInvocation } from "./execute";
import { parseInvocation } from "./parse-args";

describe("cloudflare Worker naming and collision safety", () => {
  it("namespaces default Worker names by application name so Apps do not collide", async () => {
    const first = await appWithConfig({ name: "Honkfall_Web" });
    const second = await appWithConfig({ name: "other-app" });

    const firstResult = await setupCloudflare(first, new RecordingRunner(), ["--env", "dev"]);
    const secondResult = await setupCloudflare(second, new RecordingRunner(), ["--env", "dev"]);

    expect(firstResult.payload).toMatchObject({ workerName: "splitch-config-honkfall-web-dev" });
    expect(secondResult.payload).toMatchObject({ workerName: "splitch-config-other-app-dev" });
    expect((await appConfig(first)).services).toEqual([
      { binding: "SPLITCH", service: "splitch-config-honkfall-web-dev" },
    ]);
    expect((await appConfig(second)).services).toEqual([
      { binding: "SPLITCH", service: "splitch-config-other-app-dev" },
    ]);
  });

  it("fails before deploy when wrangler.jsonc omits top-level name and no --worker-name is given", async () => {
    const cwd = await appWithConfig({ compatibility_date: "2026-08-22" });
    const runner = new RecordingRunner();

    await expect(setupCloudflare(cwd, runner, ["--env", "dev"])).rejects.toThrow(
      /must declare a top-level "name".*--worker-name/,
    );
    expect(runner.calls.some((call) => call.args.includes("deploy"))).toBe(false);
  });

  it("fails before deploy when the derived Worker name exceeds 63 characters", async () => {
    const cwd = await appWithConfig({ name: "a".repeat(45) });
    const runner = new RecordingRunner();

    await expect(setupCloudflare(cwd, runner, ["--env", "production"])).rejects.toThrow(
      /over 63 characters.*--worker-name/,
    );
    expect(runner.calls.some((call) => call.args.includes("deploy"))).toBe(false);
  });
});

describe("cloudflare --worker-name and legacy state compatibility", () => {
  it("supports an explicit --worker-name across setup, reruns, status, and remove", async () => {
    const cwd = await appWithConfig({ name: "a".repeat(45) });
    const customName = "splitch-config-short-prod";

    const setupResult = await setupCloudflare(cwd, new RecordingRunner(), [
      "--env",
      "production",
      "--worker-name",
      customName,
    ]);
    expect(setupResult.payload).toMatchObject({ workerName: customName });
    expect((await appConfig(cwd)).services).toEqual([{ binding: "SPLITCH", service: customName }]);
    expect(
      JSON.parse(await readFile(generatedPaths(cwd, "production").configPath, "utf8")).name,
    ).toBe(customName);

    // Exact reruns pass with matching or omitted --worker-name, and fail with a different one.
    await setupCloudflare(cwd, new RecordingRunner(), [
      "--env",
      "production",
      "--worker-name",
      customName,
    ]);
    await setupCloudflare(cwd, new RecordingRunner(), ["--env", "production"]);
    await expect(
      setupCloudflare(cwd, new RecordingRunner(), [
        "--env",
        "production",
        "--worker-name",
        "splitch-config-other-prod",
      ]),
    ).rejects.toThrow(/uses Worker "splitch-config-short-prod", not "splitch-config-other-prod"/);

    const statusResult = await runCloudflare(
      cwd,
      new RecordingRunner(),
      ["cloudflare", "status", "--env", "production"],
      { fetch: async () => Response.json(INSTALLATION_STATUS) },
    );
    expect(statusResult.payload).toMatchObject({ workerName: customName });

    const removeRunner = new RecordingRunner();
    await runCloudflare(cwd, removeRunner, ["cloudflare", "remove", "--env", "production"], {
      fetch: async () => Response.json(null),
    });
    expect(removeRunner.calls.find((call) => call.args.includes("delete"))?.args).toContain(
      customName,
    );
    expect((await appConfig(cwd)).services).toEqual([]);
  });

  it.each([
    "customer-worker",
    "splitch-config-Upper",
    "splitch-config-trailing-",
    `splitch-config-${"a".repeat(50)}`,
  ])("rejects invalid --worker-name %s before deploy", async (invalidName) => {
    const cwd = await appWithConfig({ name: "customer-app" });
    const runner = new RecordingRunner();

    await expect(
      setupCloudflare(cwd, runner, ["--env", "dev", "--worker-name", invalidName]),
    ).rejects.toThrow(/must start with "splitch-config-"/);
    expect(runner.calls).toEqual([]);
  });

  it("rejects --worker-name on status and remove", async () => {
    const cwd = await appWithConfig(APP_CONFIG);
    for (const command of ["status", "remove"] as const) {
      const errors: string[] = [];
      const result = await executeInvocation(
        parseInvocation([
          "cloudflare",
          command,
          "--env",
          "dev",
          "--worker-name",
          "splitch-config-custom",
        ]),
        { cwd, io: { log: () => {}, error: (line) => errors.push(line) } },
      );

      expect(result.exitCode).not.toBe(0);
      expect(errors.join("\n")).toContain(
        `--worker-name is not accepted by splitch cloudflare ${command}`,
      );
    }
  });
});

describe("cloudflare legacy state compatibility", () => {
  it("remains backwards compatible with legacy splitch-config-<env> installations", async () => {
    const cwd = await appWithConfig({
      name: "customer-app",
      env: {
        preview: {},
        production: {
          services: [{ binding: "SPLITCH", service: "splitch-config-production" }],
        },
      },
    });
    const legacyPaths = generatedPaths(cwd, "production");
    await mkdir(legacyPaths.directory, { recursive: true });
    await writeFile(legacyPaths.configPath, JSON.stringify({ name: "splitch-config-production" }));
    await writeFile(
      legacyPaths.entryPath,
      'export { default, SplitchState } from "@splitch/cloudflare/worker";\n',
    );
    await writeState(legacyPaths.statePath, {
      version: 1,
      environment: "production",
      workerName: "splitch-config-production",
      installationId: "00000000-0000-4000-8000-000000000000",
      pushSecret: "p".repeat(43),
      endpoint:
        "https://splitch-config-production.customer.workers.dev/integrations/splitch/configuration",
      appConfigPath: join(cwd, "wrangler.jsonc"),
      appBindingPath: ["env", "production", "services"],
    });

    const statusResult = await runCloudflare(
      cwd,
      new RecordingRunner(),
      ["cloudflare", "status", "--env", "production"],
      { fetch: async () => Response.json(INSTALLATION_STATUS) },
    );
    expect(statusResult.payload).toMatchObject({ workerName: "splitch-config-production" });

    // Setting up a new Environment still includes the legacy Worker's config in wrangler types.
    const devRunner = new RecordingRunner();
    await setupCloudflare(cwd, devRunner, ["--env", "dev", "--wrangler-env", "preview"]);
    expect(wranglerTypesConfigs(devRunner)).toEqual([
      "wrangler.jsonc",
      ".splitch/cloudflare/dev/wrangler.jsonc",
      ".splitch/cloudflare/production/wrangler.jsonc",
    ]);

    // Rerunning legacy production preserves its Worker name instead of renaming it.
    const rerunResult = await setupCloudflare(cwd, new RecordingRunner(), ["--env", "production"]);
    expect(rerunResult.payload).toMatchObject({ workerName: "splitch-config-production" });
  });

  it("rejects a state file whose Worker name disagrees with the committed integration config", async () => {
    const cwd = await appWithConfig({ name: "customer-app" });
    await setupCloudflare(cwd, new RecordingRunner(), ["--env", "production"]);
    const current = await recordedState(cwd, "production");
    await writeState(generatedPaths(cwd, "production").statePath, {
      ...current,
      workerName: "splitch-config-other-app-production",
    });

    await expect(
      runCloudflare(cwd, new RecordingRunner(), ["cloudflare", "remove", "--env", "production"], {
        fetch: async () => Response.json(null),
      }),
    ).rejects.toThrow(/unexpected Worker/);
  });
});

describe("cloudflare remote Worker ownership check", () => {
  it("refuses before writing files or deploying when the Worker belongs to another installation", async () => {
    const cwd = await appWithConfig({ name: "customer-app" });
    const runner = new ExistingWorkerRunner({
      installationId: "11111111-1111-4111-8111-111111111111",
    });

    await expect(setupCloudflare(cwd, runner, ["--env", "dev"])).rejects.toThrow(
      /already exists and belongs to Splitch installation 11111111-1111-4111-8111-111111111111.*--worker-name/,
    );
    expect(runner.calls.some((call) => call.args.includes("deploy"))).toBe(false);
    await expect(readFile(generatedPaths(cwd, "dev").configPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("refuses before deploying when an existing Worker has no SPLITCH_INSTALLATION_ID var", async () => {
    const cwd = await appWithConfig({ name: "customer-app" });
    const runner = new ExistingWorkerRunner({ installationId: null });

    await expect(setupCloudflare(cwd, runner, ["--env", "dev"])).rejects.toThrow(
      /already exists and is not owned by Splitch installation.*--worker-name/,
    );
    expect(runner.calls.some((call) => call.args.includes("deploy"))).toBe(false);
  });

  it("allows an exact rerun when the remote Worker belongs to the same installation", async () => {
    const cwd = await appWithConfig({ name: "customer-app" });
    await setupCloudflare(cwd, new RecordingRunner(), ["--env", "dev"]);
    const installed = await recordedState(cwd, "dev");
    const runner = new ExistingWorkerRunner({ installationId: installed.installationId });

    const result = await setupCloudflare(cwd, runner, ["--env", "dev"]);

    expect(result.exitCode).toBe(0);
    expect(runner.calls.some((call) => call.args.includes("deploy"))).toBe(true);
  });

  it("proceeds when Cloudflare reports the Worker has no deployments", async () => {
    const cwd = await appWithConfig({ name: "customer-app" });
    const runner = new StatusErrorRunner(
      "The Worker splitch-config-customer-app-dev has no deployments.",
    );

    const result = await setupCloudflare(cwd, runner, ["--env", "dev"]);

    expect(result.exitCode).toBe(0);
    expect(runner.calls.some((call) => call.args.includes("deploy"))).toBe(true);
  });

  it("fails loud when checking the existing Worker fails for an unexpected reason", async () => {
    const cwd = await appWithConfig({ name: "customer-app" });
    const runner = new StatusErrorRunner("Authentication error [code: 10000]");

    await expect(setupCloudflare(cwd, runner, ["--env", "dev"])).rejects.toThrow(
      /Wrangler failed while checking existing Worker splitch-config-customer-app-dev/,
    );
    expect(runner.calls.some((call) => call.args.includes("deploy"))).toBe(false);
  });
});

class ExistingWorkerRunner extends RecordingRunner {
  constructor(private readonly remote: { readonly installationId: string | null }) {
    super();
  }

  override async run(
    command: string,
    args: readonly string[],
    options: { cwd: string; input?: string },
  ) {
    if (args.includes("deployments") && args.includes("status")) {
      this.calls.push({ command, args });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: "dep-1",
          versions: [{ version_id: "ver-1", percentage: 100 }],
        }),
        stderr: "",
      };
    }
    if (args.includes("versions") && args.includes("view")) {
      this.calls.push({ command, args });
      const bindings = this.remote.installationId
        ? [
            {
              type: "plain_text",
              name: "SPLITCH_INSTALLATION_ID",
              text: this.remote.installationId,
            },
          ]
        : [];
      return {
        exitCode: 0,
        stdout: JSON.stringify({ id: "ver-1", resources: { bindings } }),
        stderr: "",
      };
    }
    return super.run(command, args, options);
  }
}

class StatusErrorRunner extends RecordingRunner {
  constructor(private readonly stderrMessage: string) {
    super();
  }

  override async run(
    command: string,
    args: readonly string[],
    options: { cwd: string; input?: string },
  ) {
    if (args.includes("deployments") && args.includes("status")) {
      this.calls.push({ command, args });
      return { exitCode: 1, stdout: "", stderr: this.stderrMessage };
    }
    return super.run(command, args, options);
  }
}
