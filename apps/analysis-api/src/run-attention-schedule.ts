import {
  type RunAttentionBatchResponse,
  type RunAttentionReading,
  RunAttentionReadingSchema,
  type RunAttentionRef,
} from "@splitch/contracts";
import type { RunAttentionEvidence } from "./run-attention-evidence";
import { unavailableRunAttention } from "./run-attention-summary";

export const ALARM_BATCH_SIZE = 4;
export const EVIDENCE_PROBE_BATCH_SIZE = 50;
export const NEXT_BATCH_MS = 1_000;
// Only share requests admitted before Tinybird observes the App. Later requests
// must see any privacy mutation committed while an earlier probe was in flight.
export const PROBE_JOIN_MS = 5;
export const RETRY_MS = 30_000;
export const PROACTIVE_RECHECK_MS = 15 * 60 * 1_000;
export const OBSERVATION_LEASE_MS = 24 * 60 * 60 * 1_000;

export type StoredRun = {
  run_key: string;
  ticket: string;
  observed_until: number;
  next_attempt: number | null;
  retry_count: number;
  evidence: string | null;
  expires_at: number | null;
  summary: string | null;
};

export function staleBatch(appId: string, runs: RunAttentionRef[]): RunAttentionBatchResponse {
  return { appId, items: runs.map((run) => ({ run, reading: unavailableRunAttention("stale") })) };
}

export function readSummary(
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

export function retryableSummary(summary: string | null): boolean {
  if (!summary) return false;
  const parsed = RunAttentionReadingSchema.parse(JSON.parse(summary));
  return parsed.state === "unavailable" && parsed.retryable;
}

export function nextAttemptOnObserve(
  entry: StoredRun | undefined,
  changed: boolean,
  now: number,
): number | undefined {
  const existing = entry?.next_attempt ?? null;
  if (changed) {
    // A read can discover new evidence before the periodic probe. Bring the
    // probe forward while honoring the shorter recovery interval for a claimed job.
    return existing === null || existing > now + RETRY_MS ? now : existing;
  }
  if (existing !== null && entry && entry.observed_until > now + OBSERVATION_LEASE_MS / 2) {
    return undefined;
  }
  return existing ?? now + PROACTIVE_RECHECK_MS;
}

export function retryDelayMs(retryCount: number): number {
  return Math.min(PROACTIVE_RECHECK_MS, RETRY_MS * 2 ** Math.max(0, retryCount - 1));
}

export function refFromKey(key: string): RunAttentionRef {
  const [environmentId, experimentId, runId] = JSON.parse(key) as [string, string, string];
  return { environmentId, experimentId, runId };
}
