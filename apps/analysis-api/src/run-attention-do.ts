import { DurableObject } from "cloudflare:workers";
import {
  type RunAttentionBatchResponse,
  type RunAttentionReading,
  RunAttentionReadingSchema,
  type RunAttentionRef,
  runAttentionKey,
} from "@splitch/contracts";
import type { AnalysisWorkerEnv } from "./env";
import { type RunAttentionEvidence, readRunAttentionEvidence } from "./run-attention-evidence";
import { computeRunAttention, unavailableRunAttention } from "./run-attention-summary";
import { createTinybirdReadTransport } from "./tinybird";

const ALARM_BATCH_SIZE = 4;
const NEXT_BATCH_MS = 1_000;
// Only share requests admitted before Tinybird observes the App. Later requests
// must see any privacy mutation committed while an earlier probe was in flight.
const PROBE_JOIN_MS = 5;
const RETRY_MS = 30_000;
const PROACTIVE_RECHECK_MS = 15 * 60 * 1_000;
const OBSERVATION_LEASE_MS = 24 * 60 * 60 * 1_000;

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
  private evidenceEpoch = 0;
  private readonly probes = new Map<string, Promise<Map<string, RunAttentionEvidence>>>();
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
    const epoch = this.evidenceEpoch;
    const evidence = await this.probe(appId, runs, epoch);
    if (epoch !== this.evidenceEpoch) return staleBatch(appId, runs);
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
      const current = evidence.get(key);
      this.observe(key, entry, current, now);
      return { run, reading: readSummary(entry, current, now) };
    });
    await this.schedule();
    return epoch === this.evidenceEpoch ? { appId, items } : staleBatch(appId, runs);
  }

  private probe(appId: string, runs: RunAttentionRef[], epoch: number) {
    const key = JSON.stringify([epoch, runs.map(runAttentionKey).sort()]);
    const existing = this.probes.get(key);
    if (existing) return existing;
    const result = new Promise<void>((resolve) => setTimeout(resolve, PROBE_JOIN_MS)).then(() => {
      this.probes.delete(key);
      return readRunAttentionEvidence(this.tinybird, appId, runs, Date.now());
    });
    this.probes.set(key, result);
    this.ctx.waitUntil(
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }

  private observe(
    key: string,
    entry: StoredRun | undefined,
    current: RunAttentionEvidence | undefined,
    now: number,
  ): void {
    if (!current?.supported) return;
    let nextAttempt = entry?.next_attempt ?? null;
    if (entry?.evidence !== current.key) {
      // A read can discover new evidence before the periodic probe. Bring the
      // probe forward while honoring the shorter recovery interval for a claimed job.
      if (nextAttempt === null || nextAttempt > now + RETRY_MS) nextAttempt = now;
    } else {
      if (nextAttempt !== null && entry.observed_until > now + OBSERVATION_LEASE_MS / 2) return;
      nextAttempt ??= now + PROACTIVE_RECHECK_MS;
    }
    this.sql.exec(
      `INSERT INTO runs (run_key, ticket, observed_until, next_attempt) VALUES (?, ?, ?, ?)
       ON CONFLICT(run_key) DO UPDATE SET observed_until = excluded.observed_until,
         next_attempt = excluded.next_attempt`,
      key,
      crypto.randomUUID(),
      now + OBSERVATION_LEASE_MS,
      nextAttempt,
    );
  }

  invalidateEvidence(): void {
    // Fence reads already in flight when the privacy mutation completes.
    this.evidenceEpoch += 1;
  }

  async reset(): Promise<void> {
    this.invalidateEvidence();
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
    const epoch = this.evidenceEpoch;
    const { app_id: appId } = this.sql.exec<{ app_id: string }>("SELECT app_id FROM app").one();
    const runs = jobs.map(({ run_key }) => refFromKey(run_key));
    const before = await readRunAttentionEvidence(this.tinybird, appId, runs, readAt);
    if (epoch !== this.evidenceEpoch) return;
    const computed = await Promise.all(
      jobs.map(async (job) => {
        const expected = before.get(job.run_key);
        if (!expected?.supported) {
          this.sql.exec("DELETE FROM runs WHERE ticket = ?", job.ticket);
          return null;
        }
        if (job.evidence === expected.key && !retryableSummary(job.summary)) {
          const nextAttempt = Date.now() + PROACTIVE_RECHECK_MS;
          this.sql.exec(
            `UPDATE runs SET next_attempt = CASE WHEN observed_until > ? THEN ? END
             WHERE ticket = ?`,
            nextAttempt,
            nextAttempt,
            job.ticket,
          );
          return null;
        }
        const run = refFromKey(job.run_key);
        return {
          job,
          expected,
          value: await computeRunAttention(this.tinybird, { appId, ...run }, readAt, expected),
        };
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
    if (epoch !== this.evidenceEpoch) return;
    for (const { job, expected, value } of completed) {
      if (after.get(job.run_key)?.key !== expected.key) continue;
      const publishedAt = Date.now();
      const delay =
        value.summary.state === "unavailable" && value.summary.retryable
          ? RETRY_MS
          : PROACTIVE_RECHECK_MS;
      const nextAttempt = publishedAt + delay;
      this.sql.exec(
        `UPDATE runs SET evidence = ?, expires_at = ?, summary = ?,
         next_attempt = CASE WHEN observed_until > ? THEN ? END
         WHERE ticket = ? AND observed_until > ?`,
        expected.key,
        value.expiresAt,
        JSON.stringify(value.summary),
        nextAttempt,
        nextAttempt,
        job.ticket,
        publishedAt,
      );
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

function staleBatch(appId: string, runs: RunAttentionRef[]): RunAttentionBatchResponse {
  return { appId, items: runs.map((run) => ({ run, reading: unavailableRunAttention("stale") })) };
}

function readSummary(
  entry: StoredRun | undefined,
  current: RunAttentionEvidence | undefined,
  now: number,
): RunAttentionReading {
  if (!current) return { state: "no_data" };
  if (!current.supported) return unavailableRunAttention("unsupported_analysis_version");
  if (!entry?.summary) return unavailableRunAttention("missing");
  if (entry.evidence !== current.key) return unavailableRunAttention("stale");
  if (entry.expires_at !== null && entry.expires_at <= now)
    return unavailableRunAttention("outcome_history_expired");
  return RunAttentionReadingSchema.parse(JSON.parse(entry.summary));
}

function retryableSummary(summary: string | null): boolean {
  if (!summary) return false;
  const parsed = RunAttentionReadingSchema.parse(JSON.parse(summary));
  return parsed.state === "unavailable" && parsed.retryable;
}

function refFromKey(key: string): RunAttentionRef {
  const [environmentId, experimentId, runId] = JSON.parse(key) as [string, string, string];
  return { environmentId, experimentId, runId };
}
