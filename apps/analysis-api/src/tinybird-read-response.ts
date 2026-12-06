import type { PerformanceSpanHandle } from "@splitch/observability/performance-spans";

export class TinybirdReadError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "TinybirdReadError";
  }

  get invalidQuery(): boolean {
    return this.status === 400 || this.status === 422;
  }
}

interface TinybirdReadBody {
  data?: unknown;
  statistics?: { rows_read?: unknown; bytes_read?: unknown; elapsed?: unknown };
}

export async function parseTinybirdRead(
  response: Response,
  span: PerformanceSpanHandle,
): Promise<readonly unknown[]> {
  let body: TinybirdReadBody;
  try {
    body = (await response.json()) as TinybirdReadBody;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new TinybirdReadError(`Tinybird pipe read returned invalid JSON: ${message}`);
  }
  if (!Array.isArray(body?.data)) {
    throw new TinybirdReadError("Tinybird pipe read returned a malformed payload");
  }
  recordQueryStatistics(span, body.statistics);
  return body.data;
}

function recordQueryStatistics(
  span: PerformanceSpanHandle,
  statistics: TinybirdReadBody["statistics"],
): void {
  if (typeof statistics?.rows_read === "number")
    span.setAttribute("tinybird.query.rows_read", statistics.rows_read);
  if (typeof statistics?.bytes_read === "number")
    span.setAttribute("tinybird.query.bytes_read", statistics.bytes_read);
  if (typeof statistics?.elapsed === "number")
    span.setAttribute("tinybird.query.elapsed_ms", statistics.elapsed * 1_000);
}
