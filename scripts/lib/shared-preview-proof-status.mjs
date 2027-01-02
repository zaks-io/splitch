/**
 * What the job summary says about the two credential proofs (SPL-737).
 *
 * The dark-launch journey uses a temporary Personal Access Token, and OAuth onboarding is proven
 * separately. Each has its own line, so a pass on one never reads as a pass on the other.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { oauthNotRun, oauthPrerequisiteGap } from "../dark-launch/oauth-onboarding.mjs";
import { mcpAuthorizationServer } from "./shared-preview-mcp-issuer.mjs";

const TOKEN_ID = /^pat_[0-9a-f]{32}$/;
const TOKEN_NAME = /^dark-launch-[\w-]+$/;

/** A rejected report is named in `errors` and on its own line, and never hides the other proof. */
export function readProofStatus(reportRoot, { darkLaunchOutcome, deployedCommitSha }) {
  const errors = [];
  const line = (label, file, describe) => {
    try {
      return `- ${label}: ${describe(readJson(resolve(reportRoot, file)))}`;
    } catch (error) {
      errors.push(`${label}: ${error.message}`);
      return `- ${label}: **report rejected, proof missing**. The summary step's log says why`;
    }
  };
  const lines = [
    line("Dark-launch access token", "dark-launch-credential.json", (credential) =>
      describeToken(credential, darkLaunchOutcome),
    ),
    line("OAuth onboarding", "oauth-onboarding.json", (report) =>
      describeOAuth(report, deployedCommitSha),
    ),
  ];
  return { lines, errors };
}

function describeToken(credential, darkLaunchOutcome) {
  if (!credential) {
    // A pass always mints a token, so a missing report then means its cleanup went unreported.
    if (darkLaunchOutcome === "success") {
      return "**cleanup unproven**: dark-launch passed but left no token report";
    }
    return darkLaunchOutcome === "failure"
      ? "none requested before the phase ended"
      : "none, because dark-launch did not run";
  }
  if (credential.tokenId !== undefined && !TOKEN_ID.test(credential.tokenId)) {
    throw new Error("dark-launch credential report has an invalid token id");
  }
  const token = `\`${credential.tokenId}\``;
  switch (credential.status) {
    case "revoked":
      return `revoked (${token})`;
    case "revocation_failed":
      return `**not revoked**: revoking ${token} failed, so revoke it by hand`;
    case "revocation_pending":
      return `**cleanup unproven**: the run stopped before revoking ${token}, so revoke it by hand`;
    case "mint_requested":
      if (!TOKEN_NAME.test(credential.name)) {
        throw new Error("dark-launch credential report has an invalid token name");
      }
      return `**cleanup unproven**: no token id came back, so revoke \`${credential.name}\` by hand if it exists`;
    default:
      throw new Error("dark-launch credential report has an unknown status");
  }
}

function describeOAuth(report, deployedCommitSha) {
  const proof = report ?? oauthNotRun(pendingReason());
  if (proof.status === "not_run") return `**not run, proof pending**: ${proof.reason}`;
  if (proof.status === "failed") return "**failed, proof pending**";
  if (proof.status !== "passed" || proof.kind !== "oauth_authorization_code") {
    throw new Error("OAuth onboarding report has an unknown status or proof kind");
  }
  if (!deployedCommitSha || proof.deployedCommitSha !== deployedCommitSha) {
    throw new Error("OAuth onboarding report belongs to another deployed commit");
  }
  return `passed for \`${proof.resource}\` through \`${proof.issuer}\``;
}

function pendingReason() {
  return oauthPrerequisiteGap({
    previewIssuer: mcpAuthorizationServer("shared-preview"),
    productionIssuer: mcpAuthorizationServer("production"),
    requested: false,
  });
}

function readJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}
