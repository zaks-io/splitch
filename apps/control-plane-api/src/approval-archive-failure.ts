type ArchiveCheck =
  | "missing_resolved_at"
  | "read_back_miss"
  | "checksum_mismatch"
  | "version_mismatch"
  | "row_count_mismatch";

export class ArchiveCheckError extends Error {
  constructor(
    readonly step: ArchiveCheck,
    message: string,
  ) {
    super(message);
  }
}

export class ApprovalArchiveFailure extends AggregateError {
  readonly failureSteps: readonly (ArchiveCheck | "candidate_error")[];

  constructor(failures: Array<{ requestId: string; error: unknown }>) {
    super(
      failures.map(
        ({ requestId, error }) =>
          new Error(`Approval Request ${requestId} archival failed`, { cause: error }),
      ),
      `Approval Request archival failed for ${failures.length} candidate(s): ${failures.map(({ requestId }) => requestId).join(", ")}`,
    );
    // Keep every distinct check even when the scrubbed fault truncates a long aggregate.
    this.failureSteps = [
      ...new Set(
        failures.map(({ error }) =>
          error instanceof ArchiveCheckError ? error.step : "candidate_error",
        ),
      ),
    ];
  }
}
