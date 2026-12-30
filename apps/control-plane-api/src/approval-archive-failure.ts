type ArchiveCheck =
  | "app_scope_mismatch"
  | "identity_mismatch"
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
  readonly failureStepCounts: Partial<Record<ArchiveCheck | "candidate_error", number>> = {};

  constructor(failures: Array<{ requestId: string; error: unknown }>) {
    super(
      failures.map(
        ({ requestId, error }) =>
          new Error(`Approval Request ${requestId} archival failed`, { cause: error }),
      ),
      `Approval Request archival failed for ${failures.length} candidate(s): ${failures.map(({ requestId }) => requestId).join(", ")}`,
    );
    // Count all candidates even when the scrubbed fault truncates a long aggregate.
    for (const { error } of failures) {
      const step = error instanceof ArchiveCheckError ? error.step : "candidate_error";
      this.failureStepCounts[step] = (this.failureStepCounts[step] ?? 0) + 1;
    }
  }
}
