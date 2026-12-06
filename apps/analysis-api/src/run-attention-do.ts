import { DurableObject } from "cloudflare:workers";
import {
  type RunAttentionBatchResponse,
  type RunAttentionRef,
  RunAttentionSummarySchema,
  runAttentionKey,
} from "@splitch/contracts";
import type { AnalysisWorkerEnv } from "./env";
import { readRunAttentionEvidence } from "./run-attention-evidence";
import { computeRunAttention } from "./run-attention-summary";
import { createTinybirdReadTransport } from "./tinybird";

const ALARM_BATCH_SIZE = 4;
const NEXT_BATCH_MS = 1_000;
const RETRY_MS = 30_000;
const OBSERVATION_LEASE_MS = 60 * 60 * 1_000;

type StoredRun = {
  run_key: string;
  ticket: string;
  observed_until: number;
  next_attempt: number | null;
  evidence: string | null;
  expires_at: number | null;
  summary: string | null;
};

/** The App is the scheduling and privacy boundary. Work always names a full Run reference. */
export class AppRunAttentionDurableObject extends DurableObject<AnalysisWorkerEnv> {
  private readonly sql = this.ctx.storage.sql;
  private refreshing = false;
  private readonly tinybird = createTinybirdReadTransport(this.env);

  constructor(ctx: DurableObjectState, env: AnalysisWorkerEnv) {
    super(ctx, env);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS app (slot INTEGER PRIMARY KEY CHECK (slot = 1), app_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs (
        run_key TEXT PRIMARY KEY,
        ticket TEXT NOT NULL,
        observed_until INTEGER NOT NULL,
        next_attempt INTEGER,
        evidence TEXT,
        expires_at INTEGER,
        summary TEXT
      );
      CREATE INDEX IF NOT EXISTS runs_due ON runs (next_attempt);
      CREATE INDEX IF NOT EXISTS runs_observed ON runs (observed_until);`);
  }

  async read(appId: string, runs: RunAttentionRef[]): Promise<RunAttentionBatchResponse> {
    this.sql.exec("INSERT OR IGNORE INTO app (slot, app_id) VALUES (1, ?)", appId);
    const identity = this.sql.exec<{ app_id: string }>("SELECT app_id FROM app").one();
    if (identity.app_id !== appId) throw new Error("Run attention App scope mismatch");
    const readAt = Date.now();
    const evidence = await readRunAttentionEvidence(this.tinybird, appId, runs, readAt);
    const now = Date.now();
    const keys = runs.map(runAttentionKey);
    const stored = new Map(
      this.sql
        .exec<StoredRun>(
          "SELECT * FROM runs WHERE run_key IN (SELECT value FROM json_each(?))",
          JSON.stringify(keys),
        )
        .toArray()
        .map((row) => [row.run_key, row]),
    );

    const items = runs.map((run) => {
      const key = runAttentionKey(run);
      const entry = stored.get(key);
      const version = evidence.get(key)?.key;
      this.observe(key, entry, version, now);
      return { run, reading: readSummary(entry, version, now) };
    });
    await this.schedule();
    return { appId, items };
  }

  private observe(
    key: string,
    entry: StoredRun | undefined,
    version: string | undefined,
    now: number,
  ): void {
    const pending = version === undefined || entry?.evidence !== version;
    if (!pending && entry.observed_until > now + OBSERVATION_LEASE_MS / 2) return;
    this.sql.exec(
      `INSERT INTO runs (run_key, ticket, observed_until, next_attempt) VALUES (?, ?, ?, ?)
       ON CONFLICT(run_key) DO UPDATE SET observed_until = excluded.observed_until,
         next_attempt = coalesce(runs.next_attempt, excluded.next_attempt)`,
      key,
      crypto.randomUUID(),
      now + OBSERVATION_LEASE_MS,
      pending ? now : null,
    );
  }

  async reset(): Promise<void> {
    // An in-flight alarm can update only the ticket it claimed. Re-enrollment
    // after reset gets a new ticket even if the same Run and evidence return.
    this.sql.exec("DELETE FROM runs");
    await this.ctx.storage.deleteAlarm();
  }

  override async alarm(): Promise<void> {
    if (this.refreshing) return;
    const now = Date.now();
    this.sql.exec("DELETE FROM runs WHERE observed_until <= ?", now);
    const jobs = this.sql
      .exec<StoredRun>(
        "SELECT * FROM runs WHERE next_attempt <= ? ORDER BY next_attempt, run_key LIMIT ?",
        now,
        ALARM_BATCH_SIZE,
      )
      .toArray();
    if (jobs.length > 0) {
      // Persist recovery before calling Tinybird. A canceled invocation or
      // transient failure leaves this work eligible again without another poll.
      this.sql.exec(
        `UPDATE runs SET next_attempt = ? WHERE ticket IN (SELECT value FROM json_each(?))`,
        now + RETRY_MS,
        JSON.stringify(jobs.map((job) => job.ticket)),
      );
      this.refreshing = true;
      try {
        await this.schedule();
        await this.refresh(jobs, now);
      } finally {
        this.refreshing = false;
      }
    }
    await this.schedule();
  }

  private async refresh(jobs: StoredRun[], readAt: number): Promise<void> {
    const { app_id: appId } = this.sql.exec<{ app_id: string }>("SELECT app_id FROM app").one();
    const runs = jobs.map(({ run_key }) => refFromKey(run_key));
    const before = await readRunAttentionEvidence(this.tinybird, appId, runs, readAt);
    const computed = await Promise.all(
      jobs.map(async (job) => {
        const run = refFromKey(job.run_key);
        const expected = before.get(job.run_key);
        if (!expected) return null;
        if (job.evidence === expected.key) return { job, expected, computed: null };
        try {
          return {
            job,
            expected,
            computed: await computeRunAttention(this.tinybird, { appId, ...run }, readAt, expected),
          };
        } catch (cause) {
          console.error("Run attention refresh failed", {
            appId,
            runId: run.runId,
            error: cause instanceof Error ? cause.name : "unknown",
          });
          return null;
        }
      }),
    );
    const completed = computed.filter((result) => result !== null);
    if (completed.length === 0) return;

    const after = await readRunAttentionEvidence(
      this.tinybird,
      appId,
      completed.map(({ job }) => refFromKey(job.run_key)),
      Date.now(),
    );
    for (const result of completed) {
      const { job, expected, computed: value } = result;
      if (after.get(job.run_key)?.key !== expected.key) continue;
      if (!value) {
        this.sql.exec("UPDATE runs SET next_attempt = NULL WHERE ticket = ?", job.ticket);
      } else {
        this.sql.exec(
          `UPDATE runs SET evidence = ?, expires_at = ?, summary = ?, next_attempt = NULL
           WHERE ticket = ? AND observed_until > ?`,
          expected.key,
          value.expiresAt,
          JSON.stringify(value.summary),
          job.ticket,
          Date.now(),
        );
      }
    }
  }

  private async schedule(): Promise<void> {
    const { wake_at } = this.sql
      .exec<{ wake_at: number | null }>(
        `SELECT min(at) AS wake_at FROM (
         SELECT min(next_attempt) AS at FROM runs
         UNION ALL
         SELECT min(observed_until) AS at FROM runs
       )`,
      )
      .one();
    if (wake_at === null) return;
    const next = Math.max(Date.now() + NEXT_BATCH_MS, wake_at);
    const scheduled = await this.ctx.storage.getAlarm();
    if (scheduled === null || next < scheduled) await this.ctx.storage.setAlarm(next);
  }
}

function readSummary(
  entry: StoredRun | undefined,
  version: string | undefined,
  now: number,
): RunAttentionBatchResponse["items"][number]["reading"] {
  if (!entry?.summary) return { state: "unavailable", reason: "missing" };
  if (entry.evidence !== version || (entry.expires_at !== null && entry.expires_at <= now)) {
    return { state: "unavailable", reason: "stale" };
  }
  return RunAttentionSummarySchema.parse(JSON.parse(entry.summary));
}

function refFromKey(key: string): RunAttentionRef {
  const [environmentId, experimentId, runId] = JSON.parse(key) as [string, string, string];
  return { environmentId, experimentId, runId };
}

export function appRunAttention(
  env: Pick<AnalysisWorkerEnv, "APP_RUN_ATTENTION">,
  appId: string,
): DurableObjectStub<AppRunAttentionDurableObject> {
  return env.APP_RUN_ATTENTION.getByName(appId);
}
