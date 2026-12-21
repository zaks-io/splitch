import { DurableObject } from "cloudflare:workers";
import {
  type RunAttentionBatchResponse,
  type RunAttentionRef,
  runAttentionKey,
} from "@splitch/contracts";
import type { AnalysisWorkerEnv } from "./env";
import { type RunAttentionEvidence, readRunAttentionEvidence } from "./run-attention-evidence";
import {
  ALARM_BATCH_SIZE,
  EVIDENCE_PROBE_BATCH_SIZE,
  NEXT_BATCH_MS,
  nextAttemptOnObserve,
  OBSERVATION_LEASE_MS,
  PROACTIVE_RECHECK_MS,
  PROBE_JOIN_MS,
  RETRY_MS,
  readSummary,
  refFromKey,
  retryableSummary,
  retryDelayMs,
  type StoredRun,
  staleBatch,
} from "./run-attention-schedule";
import { computeRunAttention } from "./run-attention-summary";
import { createTinybirdReadTransport } from "./tinybird";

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
        retry_count INTEGER NOT NULL DEFAULT 0,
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
    const changed = entry?.evidence !== current.key;
    const nextAttempt = nextAttemptOnObserve(entry, changed, now);
    if (nextAttempt === undefined) return;
    this.sql.exec(
      `INSERT INTO runs (run_key, ticket, observed_until, next_attempt, retry_count) VALUES (?, ?, ?, ?, 0)
       ON CONFLICT(run_key) DO UPDATE SET observed_until = excluded.observed_until,
         next_attempt = excluded.next_attempt,
         retry_count = CASE WHEN ? THEN 0 ELSE runs.retry_count END`,
      key,
      crypto.randomUUID(),
      now + OBSERVATION_LEASE_MS,
      nextAttempt,
      changed ? 1 : 0,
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
    const due = this.sql
      .exec<StoredRun>(
        "SELECT * FROM runs WHERE next_attempt <= ? ORDER BY next_attempt, run_key LIMIT ?",
        now,
        EVIDENCE_PROBE_BATCH_SIZE,
      )
      .toArray();
    // Probe warm Runs together. A missing key or retryable summary already needs
    // a compute slot, so leave excess retries untouched until the next alarm.
    const firstPending = due.findIndex(
      (job) => job.evidence === null || retryableSummary(job.summary),
    );
    const jobs = firstPending < 0 ? due : due.slice(0, Math.max(ALARM_BATCH_SIZE, firstPending));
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
    const before = await this.probeForRefresh(appId, runs, readAt, jobs);
    if (!before || epoch !== this.evidenceEpoch) return;
    const toCompute = this.planRefreshBatch(jobs, before);
    if (toCompute.length === 0) return;

    const completed = await Promise.all(
      toCompute.map(async ({ job, expected }) => ({
        job,
        expected,
        value: await computeRunAttention(
          this.tinybird,
          { appId, ...refFromKey(job.run_key) },
          readAt,
          expected,
        ),
      })),
    );
    const completedJobs = completed.map(({ job }) => job);
    const after = await this.probeForRefresh(
      appId,
      completedJobs.map(({ run_key }) => refFromKey(run_key)),
      Date.now(),
      completedJobs,
    );
    if (!after || epoch !== this.evidenceEpoch) return;
    this.publishCompleted(completed, after);
  }

  private async probeForRefresh(
    appId: string,
    runs: RunAttentionRef[],
    readAt: number,
    jobs: StoredRun[],
  ): Promise<Map<string, RunAttentionEvidence> | null> {
    try {
      return await readRunAttentionEvidence(this.tinybird, appId, runs, readAt);
    } catch {
      const failedAt = Date.now();
      for (const job of jobs) {
        const retryCount = job.retry_count + 1;
        const nextAttempt = failedAt + retryDelayMs(retryCount);
        this.sql.exec(
          `UPDATE runs SET retry_count = ?, next_attempt = CASE WHEN observed_until > ? THEN ? END
           WHERE ticket = ? AND observed_until > ?`,
          retryCount,
          nextAttempt,
          nextAttempt,
          job.ticket,
          failedAt,
        );
      }
      return null;
    }
  }

  private planRefreshBatch(jobs: StoredRun[], before: Map<string, RunAttentionEvidence>) {
    const toCompute: Array<{ job: StoredRun; expected: RunAttentionEvidence }> = [];
    const deferredTickets: string[] = [];
    for (const job of jobs) {
      const expected = before.get(job.run_key);
      if (!expected?.supported) {
        this.sql.exec("DELETE FROM runs WHERE ticket = ?", job.ticket);
      } else if (job.evidence === expected.key && !retryableSummary(job.summary)) {
        const nextAttempt = Date.now() + PROACTIVE_RECHECK_MS;
        this.sql.exec(
          `UPDATE runs SET retry_count = 0,
           next_attempt = CASE WHEN observed_until > ? THEN ? END
           WHERE ticket = ?`,
          nextAttempt,
          nextAttempt,
          job.ticket,
        );
      } else if (toCompute.length < ALARM_BATCH_SIZE) {
        toCompute.push({ job, expected });
      } else {
        deferredTickets.push(job.ticket);
      }
    }
    if (deferredTickets.length > 0) {
      this.sql.exec(
        "UPDATE runs SET evidence = NULL, next_attempt = ? WHERE ticket IN (SELECT value FROM json_each(?))",
        Date.now(),
        JSON.stringify(deferredTickets),
      );
    }
    return toCompute;
  }

  private publishCompleted(
    completed: Array<{
      job: StoredRun;
      expected: RunAttentionEvidence;
      value: Awaited<ReturnType<typeof computeRunAttention>>;
    }>,
    after: Map<string, RunAttentionEvidence>,
  ): void {
    for (const { job, expected, value } of completed) {
      if (after.get(job.run_key)?.key !== expected.key) continue;
      const publishedAt = Date.now();
      const retryable = value.summary.state === "unavailable" && value.summary.retryable;
      const retryCount = retryable ? job.retry_count + 1 : 0;
      const nextAttempt =
        publishedAt + (retryable ? retryDelayMs(retryCount) : PROACTIVE_RECHECK_MS);
      this.sql.exec(
        `UPDATE runs SET evidence = ?, expires_at = ?, summary = ?, retry_count = ?,
         next_attempt = CASE WHEN observed_until > ? THEN ? END
         WHERE ticket = ? AND observed_until > ?`,
        expected.key,
        value.expiresAt,
        JSON.stringify(value.summary),
        retryCount,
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
