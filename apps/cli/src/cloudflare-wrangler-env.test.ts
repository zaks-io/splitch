import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generatedPaths } from "./cloudflare-files";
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

const DEV_TYPES_CONFIGS = ["wrangler.jsonc", ".splitch/cloudflare/dev/wrangler.jsonc"];

describe("cloudflare setup --wrangler-env", () => {
  it("binds the named Wrangler environment while serving the selected splitch Environment", async () => {
    const cwd = await appWithConfig(APP_CONFIG);
    const runner = new RecordingRunner();

    const result = await setupCloudflare(cwd, runner, [
      "--env",
      "dev",
      "--wrangler-env",
      "preview",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.payload).toMatchObject({ workerName: "splitch-config-customer-app-dev" });
    const config = await appConfig(cwd);
    expect(config.env.preview.services).toEqual([
      { binding: "SPLITCH", service: "splitch-config-customer-app-dev" },
    ]);
    expect(config.env).not.toHaveProperty("dev");
    expect(config.env.production).not.toHaveProperty("services");
    expect(config).not.toHaveProperty("services");
    const deploy = runner.calls.find((call) => call.args.includes("deploy"));
    expect(deploy?.args).toContain(generatedPaths(cwd, "dev").configPath);
    expect(wranglerTypesConfigs(runner)).toEqual(DEV_TYPES_CONFIGS);
    expect((await recordedState(cwd, "dev")).appBindingPath).toEqual([
      "env",
      "preview",
      "services",
    ]);
  });

  it("binds the same path as the default when the names match", async () => {
    const cwd = await appWithConfig(APP_CONFIG);
    const runner = new RecordingRunner();

    await setupCloudflare(cwd, runner, ["--env", "preview", "--wrangler-env", "preview"]);

    expect((await appConfig(cwd)).env.preview.services).toEqual([
      { binding: "SPLITCH", service: "splitch-config-customer-app-preview" },
    ]);
    expect(wranglerTypesConfigs(runner)).toEqual([
      "wrangler.jsonc",
      ".splitch/cloudflare/preview/wrangler.jsonc",
    ]);
  });

  it("fails before deploy when the named Wrangler environment is missing", async () => {
    const cwd = await appWithConfig(APP_CONFIG);
    const runner = new RecordingRunner();

    await expect(
      setupCloudflare(cwd, runner, ["--env", "dev", "--wrangler-env", "staging"]),
    ).rejects.toThrow(/Wrangler Environment "staging" does not exist/);
    expect(runner.calls.some((call) => call.args.includes("deploy"))).toBe(false);
  });

  it("does not treat an inherited property as a Wrangler environment", async () => {
    const cwd = await appWithConfig(APP_CONFIG);
    const runner = new RecordingRunner();

    await expect(
      setupCloudflare(cwd, runner, ["--env", "dev", "--wrangler-env", "__proto__"]),
    ).rejects.toThrow(/Wrangler Environment "__proto__" does not exist/);
    expect(runner.calls.some((call) => call.args.includes("deploy"))).toBe(false);
  });

  it("never falls back to top-level services for an explicit name", async () => {
    const cwd = await appWithConfig({ name: "customer-app" });
    const runner = new RecordingRunner();

    await expect(
      setupCloudflare(cwd, runner, ["--env", "dev", "--wrangler-env", "preview"]),
    ).rejects.toThrow(/Wrangler Environment "preview" does not exist/);
    expect(runner.calls.some((call) => call.args.includes("deploy"))).toBe(false);
    expect(await appConfig(cwd)).not.toHaveProperty("services");
  });
});

describe("cloudflare reruns against a recorded Wrangler environment", () => {
  it("repairs an exact rerun, with or without the flag, without rebinding", async () => {
    const cwd = await appWithConfig(APP_CONFIG);
    await setupCloudflare(cwd, new RecordingRunner(), [
      "--env",
      "dev",
      "--wrangler-env",
      "preview",
    ]);
    const installed = await recordedState(cwd, "dev");

    await setupCloudflare(cwd, new RecordingRunner(), [
      "--env",
      "dev",
      "--wrangler-env",
      "preview",
    ]);
    const runner = new RecordingRunner();
    await setupCloudflare(cwd, runner, ["--env", "dev"]);

    expect(await recordedState(cwd, "dev")).toMatchObject({
      installationId: installed.installationId,
      appBindingPath: ["env", "preview", "services"],
    });
    expect((await appConfig(cwd)).env.preview.services).toHaveLength(1);
    expect(wranglerTypesConfigs(runner)).toEqual(DEV_TYPES_CONFIGS);
  });

  it("fails loud instead of moving the binding to a different Wrangler environment", async () => {
    const cwd = await appWithConfig(APP_CONFIG);
    await setupCloudflare(cwd, new RecordingRunner(), [
      "--env",
      "dev",
      "--wrangler-env",
      "preview",
    ]);
    const before = await readFile(join(cwd, "wrangler.jsonc"), "utf8");
    const runner = new RecordingRunner();

    await expect(
      setupCloudflare(cwd, runner, ["--env", "dev", "--wrangler-env", "production"]),
    ).rejects.toThrow(/binds SPLITCH at env\.preview\.services, not Wrangler Environment/);
    expect(runner.calls).toEqual([]);
    expect(await readFile(join(cwd, "wrangler.jsonc"), "utf8")).toBe(before);
  });

  it("reads status through the recorded binding path", async () => {
    const cwd = await appWithConfig(APP_CONFIG);
    await setupCloudflare(cwd, new RecordingRunner(), [
      "--env",
      "dev",
      "--wrangler-env",
      "preview",
    ]);

    const result = await runCloudflare(
      cwd,
      new RecordingRunner(),
      ["cloudflare", "status", "--env", "dev"],
      {
        fetch: async () => Response.json(INSTALLATION_STATUS),
      },
    );

    expect(result.payload).toMatchObject({
      workerName: "splitch-config-customer-app-dev",
      status: "active",
    });
  });

  it("binds a different Wrangler environment after remove, even once the old one is gone", async () => {
    const cwd = await appWithConfig(APP_CONFIG);
    await setupCloudflare(cwd, new RecordingRunner(), [
      "--env",
      "dev",
      "--wrangler-env",
      "preview",
    ]);
    await runCloudflare(cwd, new RecordingRunner(), ["cloudflare", "remove", "--env", "dev"], {
      fetch: async () => Response.json(null),
    });
    await writeFile(
      join(cwd, "wrangler.jsonc"),
      JSON.stringify({ name: "customer-app", env: { production: {} } }),
    );

    await setupCloudflare(cwd, new RecordingRunner(), [
      "--env",
      "dev",
      "--wrangler-env",
      "production",
    ]);

    expect((await appConfig(cwd)).env.production.services).toEqual([
      { binding: "SPLITCH", service: "splitch-config-customer-app-dev" },
    ]);
    expect(await recordedState(cwd, "dev")).toMatchObject({
      appBindingPath: ["env", "production", "services"],
    });
    expect((await recordedState(cwd, "dev")).removedAt).toBeUndefined();
  });

  it("rejects --wrangler-env and --top-level on commands that use the recorded binding", async () => {
    const cwd = await appWithConfig(APP_CONFIG);
    for (const [command, flagArgs, rejected] of [
      ["remove", ["--wrangler-env", "preview"], "--wrangler-env"],
      ["remove", ["--top-level"], "--top-level"],
      ["status", ["--top-level"], "--top-level"],
    ] as const) {
      const errors: string[] = [];
      const result = await executeInvocation(
        parseInvocation(["cloudflare", command, "--env", "dev", ...flagArgs]),
        { cwd, io: { log: () => {}, error: (line) => errors.push(line) } },
      );

      expect(result.exitCode).not.toBe(0);
      expect(errors.join("\n")).toContain(
        `${rejected} is not accepted by splitch cloudflare ${command}`,
      );
    }
  });
});

describe("cloudflare setup --top-level with env blocks", () => {
  const VITE_STYLE_CONFIG = { name: "honkfall-web", env: { preview: {} } };

  it("binds top-level services when wrangler.jsonc also defines env", async () => {
    const cwd = await appWithConfig(VITE_STYLE_CONFIG);
    const runner = new RecordingRunner();

    const result = await setupCloudflare(cwd, runner, ["--env", "production", "--top-level"]);

    expect(result.exitCode).toBe(0);
    expect(result.payload).toMatchObject({
      workerName: "splitch-config-honkfall-web-production",
    });
    const config = await appConfig(cwd);
    expect(config.services).toEqual([
      { binding: "SPLITCH", service: "splitch-config-honkfall-web-production" },
    ]);
    expect(config.env.preview).not.toHaveProperty("services");
    expect((await recordedState(cwd, "production")).appBindingPath).toEqual(["services"]);
    expect(wranglerTypesConfigs(runner)).toEqual([
      "wrangler.jsonc",
      ".splitch/cloudflare/production/wrangler.jsonc",
    ]);
  });

  it("rejects combining --top-level with --wrangler-env before deploy", async () => {
    const cwd = await appWithConfig(VITE_STYLE_CONFIG);
    const runner = new RecordingRunner();

    await expect(
      setupCloudflare(cwd, runner, [
        "--env",
        "production",
        "--top-level",
        "--wrangler-env",
        "preview",
      ]),
    ).rejects.toThrow(/--top-level cannot be combined with --wrangler-env/);
    expect(runner.calls).toEqual([]);
  });

  it("allows status, exact reruns, and remove on a top-level binding when env is present", async () => {
    const cwd = await appWithConfig(VITE_STYLE_CONFIG);
    await setupCloudflare(cwd, new RecordingRunner(), ["--env", "production", "--top-level"]);
    const installed = await recordedState(cwd, "production");

    const statusResult = await runCloudflare(
      cwd,
      new RecordingRunner(),
      ["cloudflare", "status", "--env", "production"],
      { fetch: async () => Response.json(INSTALLATION_STATUS) },
    );
    expect(statusResult.payload).toMatchObject({
      workerName: "splitch-config-honkfall-web-production",
      status: "active",
    });

    await setupCloudflare(cwd, new RecordingRunner(), ["--env", "production", "--top-level"]);
    await setupCloudflare(cwd, new RecordingRunner(), ["--env", "production"]);
    expect(await recordedState(cwd, "production")).toMatchObject({
      installationId: installed.installationId,
      appBindingPath: ["services"],
    });

    await expect(
      setupCloudflare(cwd, new RecordingRunner(), [
        "--env",
        "production",
        "--wrangler-env",
        "preview",
      ]),
    ).rejects.toThrow(/binds SPLITCH at services, not Wrangler Environment "preview"/);

    const removeRunner = new RecordingRunner();
    await runCloudflare(cwd, removeRunner, ["cloudflare", "remove", "--env", "production"], {
      fetch: async () => Response.json(null),
    });
    expect((await appConfig(cwd)).services).toEqual([]);
    expect(wranglerTypesConfigs(removeRunner)).toEqual(["wrangler.jsonc"]);
  });

  it("refuses --top-level on rerun when the integration is bound to a named Wrangler environment", async () => {
    const cwd = await appWithConfig(VITE_STYLE_CONFIG);
    await setupCloudflare(cwd, new RecordingRunner(), [
      "--env",
      "dev",
      "--wrangler-env",
      "preview",
    ]);
    const runner = new RecordingRunner();

    await expect(setupCloudflare(cwd, runner, ["--env", "dev", "--top-level"])).rejects.toThrow(
      /binds SPLITCH at env\.preview\.services, not top-level services/,
    );
    expect(runner.calls).toEqual([]);
  });
});
