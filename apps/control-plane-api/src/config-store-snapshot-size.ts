import { renderError } from "@splitch/worker-runtime";

export const SNAPSHOT_SIZE_MESSAGE =
  "Environment snapshot exceeds 20 MiB. Reduce the Flag, Variant, or Targeting Rule configuration in this Environment.";

const RESIZE_CODE = "ENVIRONMENT_SNAPSHOT_TOO_LARGE";

export function isSnapshotSizeRefusal(cause: unknown): boolean {
  // Match the whole D1 error. Drizzle's wrapper can echo bound input.
  for (let depth = 0; depth < 6 && cause instanceof Error; depth++) {
    if (cause.message === SNAPSHOT_SIZE_MESSAGE) return true;
    if (
      /^(?:D1_ERROR: )?ENVIRONMENT_SNAPSHOT_TOO_LARGE(?:: SQLITE_CONSTRAINT(?:_CHECK|_TRIGGER)?(?: \(extended: SQLITE_CONSTRAINT_(?:CHECK|TRIGGER)\))?)?$/u.test(
        cause.message,
      )
    ) {
      return true;
    }
    cause = cause.cause;
  }
  return false;
}

export function snapshotSizeError() {
  return {
    code: "VALIDATION_ERROR" as const,
    message: SNAPSHOT_SIZE_MESSAGE,
    details: { issues: [{ path: [], code: RESIZE_CODE, message: SNAPSHOT_SIZE_MESSAGE }] },
  };
}

export function renderSnapshotSizeError(requestId: string): Response {
  return renderError(snapshotSizeError(), { requestId });
}

export async function catchSnapshotSizeRefusal<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (cause) {
    if (!isSnapshotSizeRefusal(cause)) throw cause;
    return { ok: false, reason: RESIZE_CODE, message: SNAPSHOT_SIZE_MESSAGE } as const;
  }
}
