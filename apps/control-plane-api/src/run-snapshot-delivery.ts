import { createRepository, envScope, type Repository } from "@splitch/db";
import {
  createWorkerFaultReporter,
  serializeFault,
  workerObservabilityWithWaitUntil,
} from "@splitch/observability/worker";
import { assertAppIdentityTrafficAllowed, parseWrappedAppIdentityRecord } from "@splitch/privacy";
import type { ControlPlaneApiEnv } from "./env";
import type { RunSnapshotRow } from "./run-snapshot";
import { reportRunSnapshotFault } from "./run-snapshot-fault";

const BATCH_SIZE = 10;
const LEASE_MS = 60_000;
const APPEND_TIMEOUT_MS = 5_000;
const RETRY_APPEND_TIMEOUT_MS = 12_000;
const MAX_BACKOFF_MS = 60 * 60_000;

interface RunSnapshotRef {
  appId: string;
  environmentId: string;
  experimentId: string;
  runId: string;
}

export interface RunSnapshotDelivery {
  apiUrl?: string;
  token?: string;
  fetch?: typeof fetch;
  leaseAppIdentity?: (appId: string, retry: boolean) => Promise<number>;
  onFault?: (detail: Record<string, unknown>, cause: unknown) => void;
}

export function runSnapshotDeliveryFromEnv(
  env: ControlPlaneApiEnv,
  ctx: Pick<ExecutionContext, "waitUntil">,
): RunSnapshotDelivery {
  return {
    apiUrl: env.TINYBIRD_API_URL,
    token: env.TINYBIRD_RUN_SNAPSHOT_TOKEN,
    async leaseAppIdentity(appId, retry) {
      const lease = await env.CONFIG_STORE_WRITER.getByName(
        `app-identity:${appId}`,
      ).readAppIdentity(appId, { lease: true, runSnapshotRetry: retry });
      if (!lease || typeof lease === "string")
        throw new Error("Run Snapshot needs an App identity lease");
      if (lease.value !== null) {
        assertAppIdentityTrafficAllowed(parseWrappedAppIdentityRecord(lease.value).lifecycle);
      }
      return lease.expiresAt;
    },
    onFault: (detail) => reportRunSnapshotFault(env, ctx, detail),
  };
}

export async function runScheduledRunSnapshotDelivery(
  env: ControlPlaneApiEnv,
  event: ScheduledController,
  ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  try {
    await retryRunSnapshots(createRepository(env.DB), runSnapshotDeliveryFromEnv(env, ctx));
  } catch (cause) {
    createWorkerFaultReporter(env, workerObservabilityWithWaitUntil("control-plane-api", ctx))(
      "run_snapshot_retry_failed",
      { cron: event.cron, fault: serializeFault(cause) },
    );
    throw new Error("run_snapshot_retry_failed");
  }
}

export async function retryRunSnapshots(
  repo: Repository,
  delivery: RunSnapshotDelivery,
  now: () => number = Date.now,
): Promise<void> {
  const due = await repo.runSnapshotDeliveries.listDue(iso(now()), BATCH_SIZE);
  for (const run of due) {
    await attemptRunSnapshot(repo, delivery, run, now);
  }
}

export async function attemptRunSnapshot(
  repo: Repository,
  delivery: RunSnapshotDelivery | undefined,
  run: RunSnapshotRef,
  now: () => number,
): Promise<boolean> {
  const scope = envScope(run.appId, run.environmentId);
  const store = repo.runSnapshotDeliveries;
  const claimedAt = now();
  try {
    const claim = await store.claim(scope, run.runId, iso(claimedAt), iso(claimedAt + LEASE_MS));
    if (!claim) return false;
    const { attempt, payload } = claim;
    try {
      const identityExpiresAt = await delivery?.leaseAppIdentity?.(run.appId, attempt > 1);
      // Reset can purge the delivery while the identity RPC is waiting for the reset gate.
      if (!(await store.ownsClaim(scope, run.runId, attempt, iso(now())))) return false;
      const timeout = Math.min(
        attempt > 1 ? RETRY_APPEND_TIMEOUT_MS : APPEND_TIMEOUT_MS,
        claimedAt + LEASE_MS - now(),
        (identityExpiresAt ?? Infinity) - Date.now(),
      );
      await appendRunSnapshot(delivery, payload, timeout);
      try {
        await store.acknowledge(scope, run.runId, attempt);
      } catch (cause) {
        // An unsettled lease remains recoverable with the identical payload.
        reportDeliveryFault(delivery, run, cause, { attempt });
      }
      return true;
    } catch (cause) {
      const delay = Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** (attempt - 1));
      const updated = await store.retry(scope, run.runId, attempt, iso(now() + delay));
      if (updated) reportDeliveryFault(delivery, run, cause, { attempt });
    }
  } catch (cause) {
    reportDeliveryFault(delivery, run, cause);
  }
  return false;
}

export async function appendMeasurementRunSnapshot(
  delivery: RunSnapshotDelivery | undefined,
  run: RunSnapshotRef,
  makeRow: () => RunSnapshotRow,
): Promise<boolean> {
  try {
    const payload = JSON.stringify(makeRow());
    const expiresAt = await delivery?.leaseAppIdentity?.(run.appId, false);
    const timeout = expiresAt === undefined ? undefined : expiresAt - Date.now();
    await appendRunSnapshot(delivery, payload, timeout);
    return true;
  } catch (cause) {
    reportDeliveryFault(delivery, run, cause);
    return false;
  }
}

async function appendRunSnapshot(
  delivery: RunSnapshotDelivery | undefined,
  payload: string,
  timeout?: number,
): Promise<void> {
  if (!delivery?.apiUrl) throw new Error("Tinybird Run Snapshot API URL is unavailable");
  if (!delivery.token) throw new Error("Tinybird Run Snapshot token is unavailable");
  if (timeout !== undefined && !(timeout >= 1)) {
    throw new Error("Run Snapshot delivery lease expired");
  }
  const url = new URL("/v0/events", delivery.apiUrl);
  url.searchParams.set("name", "run_snapshots");
  url.searchParams.set("wait", "true");
  let response: Response;
  try {
    response = await (delivery.fetch ?? fetch)(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${delivery.token}`,
        "content-type": "application/json",
      },
      body: payload,
      ...(timeout === undefined ? {} : { signal: AbortSignal.timeout(Math.floor(timeout)) }),
    });
  } catch (cause) {
    throw new Error("Tinybird Run Snapshot append failed with HTTP status unavailable", { cause });
  }
  if (!response.ok) {
    throw new Error(`Tinybird Run Snapshot append failed with HTTP ${response.status}`);
  }
  const body = (await response.json()) as {
    successful_rows?: number;
    quarantined_rows?: number;
  } | null;
  if (body?.successful_rows !== 1 || body.quarantined_rows !== 0) {
    throw new Error("Tinybird did not acknowledge one successful Run Snapshot row");
  }
}

function reportDeliveryFault(
  delivery: RunSnapshotDelivery | undefined,
  run: RunSnapshotRef,
  cause: unknown,
  retry?: { attempt: number },
): void {
  const detail = { ...run, ...retry, fault: serializeFault(cause) };
  try {
    if (delivery?.onFault) delivery.onFault(detail, cause);
    else console.error("run-snapshot: Run Snapshot did not ship", detail);
  } catch {
    console.error("run-snapshot: fault sink threw", { runId: run.runId });
  }
}

function iso(ms: number) {
  return new Date(ms).toISOString();
}
