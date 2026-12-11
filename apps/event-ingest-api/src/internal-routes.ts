import { handleEvaluationCommit } from "./evaluation-commit";
import { handleEvaluationIngest, handleIngest } from "./ingest";
import type { Env } from "./types";

const ingestPath = "/api/internal/exposures";
const evaluationIngestPath = "/api/internal/evaluations";
const evaluationCommitPath = "/api/internal/evaluation-commits";
const exposureAdmissionPath = "/api/internal/exposure-admission";
const reservedExposurePath = "/api/internal/reserved-exposures";

/**
 * Binding-only writes the Evaluation Worker makes for its own App and
 * Environment scope: sealed Exposures, Evaluation commits and Evaluation
 * usage. The public hostname never mounts these paths. The shared token is
 * defense in depth on the binding door, not a public credential, and each
 * handler re-derives Organization, App, and Environment scope from the
 * request only after that compare succeeds.
 */
export const internalRoutes: Readonly<
  Record<
    string,
    {
      requestId: string;
      handle(request: Request, env: Env): Promise<Response>;
    }
  >
> = {
  [ingestPath]: {
    requestId: "ingest-request",
    handle: (request, env) => handleIngest(request, env),
  },
  [exposureAdmissionPath]: {
    requestId: "exposure-admission-request",
    handle: (request, env) => handleIngest(request, env, "admission"),
  },
  [reservedExposurePath]: {
    requestId: "reserved-exposure-request",
    handle: (request, env) => handleIngest(request, env, "reserved"),
  },
  [evaluationIngestPath]: {
    requestId: "evaluation-ingest-request",
    handle: handleEvaluationIngest,
  },
  [evaluationCommitPath]: {
    requestId: "evaluation-commit-request",
    handle: handleEvaluationCommit,
  },
};
