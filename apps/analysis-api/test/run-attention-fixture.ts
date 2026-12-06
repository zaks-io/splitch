import { APP_ID, DATA_WATERMARK, RUN_CONFIG_HASH, rowsByPipe } from "../src/results-test-support";

// Keep real Workerd timers from firing while tests drive the alarms explicitly.
export const NOW = Date.parse("2100-08-15T00:00:00.000Z");
const CLOCK_OFFSET = NOW - Date.parse("2026-08-15T00:00:00.000Z");
export const shift = (date: string) => new Date(Date.parse(date) + CLOCK_OFFSET).toISOString();
export const WATERMARK = shift(DATA_WATERMARK);

type Config = { hash: string; version: string | null };

export class TinybirdFixture {
  readonly calls: string[] = [];
  readonly versions = new Map<string, string>();
  readonly configs = new Map<string, Config>();
  readonly missing = new Set<string>();
  readonly faults = new Map<
    string,
    "analysis_provenance" | "invalid_analysis_inputs" | "analysis_unavailable"
  >();
  pauseEvidence: (() => Promise<void>) | undefined;
  private deleted = false;
  private privacyVersion = "retained";
  pauseInputs: (() => Promise<void>) | undefined;

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const mutation = this.privacyResponse(url);
    if (mutation) return mutation;
    const pipe = url.pathname.match(/^\/v0\/pipes\/([a-z_]+)\.json$/)?.[1];
    if (!pipe) throw new Error("Unexpected fixture request");
    this.calls.push(pipe);
    const params =
      init?.method === "POST" ? new URLSearchParams(String(init.body)) : url.searchParams;
    const appId = required(params, "app_id");
    if (pipe === "analysis_run_attention_evidence") {
      const response = this.evidenceResponse(appId, required(params, "run_keys"));
      await this.pauseEvidence?.();
      return response;
    }
    if (pipe === "analysis_run_inputs") await this.pauseInputs?.();
    return this.resultsResponse(pipe, appId, required(params, "run_id"));
  };

  private privacyResponse(url: URL): Response | undefined {
    if (url.pathname === "/v0/events") {
      const datasource = url.searchParams.get("name");
      if (datasource === "entity_deletions") this.privacyVersion = "suppressed";
      if (datasource === "app_identity_generation_tombstones") this.privacyVersion = "reset";
      return Response.json({ successful_rows: 1, quarantined_rows: 0 });
    }
    if (url.pathname.endsWith("/delete")) {
      this.deleted ||= url.pathname.includes("/raw_events/");
      this.privacyVersion += "-deleted";
      return Response.json({ status: "done" });
    }
    if (url.pathname === "/v0/sql") {
      return Response.json({
        data: [
          { remaining_rows: url.searchParams.get("q")?.includes("environment_id = ''") ? 1 : 0 },
        ],
      });
    }
  }

  private evidenceResponse(appId: string, keys: string): Response {
    const runs = JSON.parse(keys) as [string, string, string][];
    const available =
      appId === APP_ID ? runs.filter(([_env, _exp, run]) => !this.missing.has(run)) : runs;
    return Response.json({
      data: available.map(([environment, experiment, run]) => {
        const config = this.config(appId, run);
        return {
          app_id: appId,
          environment_id: environment,
          experiment_id: experiment,
          run_id: run,
          evidence_version:
            appId === APP_ID
              ? `${this.versions.get(run) ?? "initial"}:${this.privacyVersion}`
              : "isolated",
          config_hash: config.hash,
          analysis_version: config.version,
          data_watermark: WATERMARK,
        };
      }),
    });
  }

  private resultsResponse(pipe: string, appId: string, runId: string): Response {
    if (appId === APP_ID && this.deleted && pipe === "analysis_deduped_exposures") {
      return Response.json({ data: [] });
    }
    const rows = (rowsByPipe()[pipe] ?? []).map((row) => ({
      ...shiftDates(row as Record<string, unknown>),
      run_id: runId,
    }));
    if (pipe === "analysis_run_inputs") {
      return this.runInputs(appId, runId, rows);
    }
    const data =
      pipe === "analysis_deduped_exposures" ? rows.map((row) => ({ ...row, app_id: appId })) : rows;
    return Response.json({ data });
  }

  private runInputs(appId: string, runId: string, rows: Record<string, unknown>[]) {
    const fields = runFields(this.config(appId, runId));
    const data = rows.map((row) => ({ ...row, ...fields }));
    switch (this.faults.get(runId)) {
      case "analysis_unavailable":
        return new Response(null, { status: 503 });
      case "analysis_provenance":
        return Response.json({ data: data.map((row) => ({ ...row, run_id: "wrong_run" })) });
      case "invalid_analysis_inputs":
        return Response.json({ data: [...data, ...data] });
      default:
        return Response.json({ data });
    }
  }

  private config(appId: string, runId: string): Config {
    const config = appId === APP_ID ? this.configs.get(runId) : undefined;
    return config ?? { hash: RUN_CONFIG_HASH, version: null };
  }
}

function runFields(config: Config) {
  return {
    data_watermark: WATERMARK,
    config_hash: config.hash,
    analysis_version: config.version,
    ...(config.version
      ? { target_n: 5_000, target_n_source: "default", planned_duration_days: 7 }
      : {}),
  };
}

function shiftDates(row: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      typeof value === "string" && /^2026-07-[0-9]{2}T/.test(value) ? shift(value) : value,
    ]),
  );
}

function required(params: URLSearchParams, name: string): string {
  const value = params.get(name);
  if (value === null) throw new Error(`Missing fixture parameter ${name}`);
  return value;
}
