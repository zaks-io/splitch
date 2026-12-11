import type { AssembledExposure } from "./evaluate/exposure-assembly";

/** Sends the stored Exposure through Event Ingest. Evaluation records its own usage. */
export interface ExposureIngestSink {
  write(exposure: AssembledExposure, privacyCutoffAt?: string): Promise<void>;
}

export class ExposureIngestSinkError extends Error {
  constructor(message: string, options?: ErrorOptions & { readonly status?: number }) {
    super(message, options);
    this.name = "ExposureIngestSinkError";
    this.status = options?.status ?? null;
  }

  readonly status: number | null;
}

type FetcherLike =
  | typeof fetch
  | {
      fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
    };

interface ExposureIngestOptions {
  endpoint?: string;
  fetcher?: FetcherLike;
  token?: string;
  reservedExposure?: boolean;
}

export function makeHttpExposureIngestSink(options: ExposureIngestOptions): ExposureIngestSink {
  return {
    async write(exposure) {
      const response = await requestExposureIngest(exposure, options);
      await verifyReservedExposure(options.reservedExposure, response, exposure);
    },
  };
}

export async function requestExposureIngest(
  exposure: AssembledExposure,
  options: ExposureIngestOptions & { path?: string },
): Promise<Response> {
  if (!options.token) {
    throw new ExposureIngestSinkError("internal ingest token is unavailable");
  }
  if (options.fetcher === undefined && options.endpoint === undefined) {
    throw new ExposureIngestSinkError("Exposure ingest binding is unavailable");
  }

  let response: Response;
  try {
    response = await callFetcher(options.fetcher ?? fetch, requestUrl(options), {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.token}`,
        "content-type": "application/json",
        "x-splitch-app-id": exposure.appId,
        "x-splitch-environment-id": exposure.environmentId,
      },
      body: JSON.stringify(exposurePayload(exposure, options.reservedExposure)),
    });
  } catch (cause) {
    throw new ExposureIngestSinkError("Exposure ingest transport failed", { cause });
  }

  if (!response.ok) {
    throw new ExposureIngestSinkError(`Exposure ingest returned HTTP ${response.status}`, {
      status: response.status,
    });
  }
  return response;
}

function exposurePayload(exposure: AssembledExposure, reserved: boolean | undefined) {
  return reserved ? { ...exposure, reservedExposureAt: exposure.exposureAt } : exposure;
}

async function verifyReservedExposure(
  reserved: boolean | undefined,
  response: Response,
  exposure: AssembledExposure,
) {
  if (!reserved) return;
  const acknowledged = (await response.json()) as {
    eventId?: string;
    runId?: string;
    exposureAt?: string;
  } | null;
  if (
    acknowledged?.eventId !== exposure.eventId ||
    acknowledged.runId !== exposure.runId ||
    acknowledged.exposureAt !== exposure.exposureAt
  ) {
    throw new ExposureIngestSinkError("Event Ingest did not confirm the reserved Exposure");
  }
}

/** Test seam: records sealed Exposures for in-process harness assertions. */
export class RecordingExposureIngestSink implements ExposureIngestSink {
  readonly writes: AssembledExposure[] = [];

  constructor(
    private readonly downstream?: { write(exposure: AssembledExposure): Promise<void> },
  ) {}

  async write(exposure: AssembledExposure): Promise<void> {
    this.writes.push(exposure);
    await this.downstream?.write(exposure);
  }
}

export async function ticketFingerprint(ticket: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ticket));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function requestUrl(options: ExposureIngestOptions & { path?: string }): string {
  const endpoint = options.endpoint ?? "https://splitch-event-ingest.internal";
  const path =
    options.path ??
    (options.reservedExposure ? "/api/internal/reserved-exposures" : "/api/internal/exposures");
  return new URL(path, endpoint).toString();
}

function callFetcher(
  fetcher: FetcherLike,
  input: RequestInfo | URL,
  init: RequestInit,
): Promise<Response> {
  return typeof fetcher === "function" ? fetcher(input, init) : fetcher.fetch(input, init);
}
