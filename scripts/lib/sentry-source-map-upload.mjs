import { spawnSync } from "node:child_process";

export function uploadSentrySourceMaps({ releaseName, missingEnv, outDir }) {
  if (missingEnv.length > 0) {
    console.warn(
      `deploy-worker-with-sentry: missing Sentry source map upload env: ${missingEnv.join(
        ", ",
      )}; skipping Sentry upload`,
    );
    return;
  }

  if (!ensureSentryRelease(releaseName)) return;
  // The Worker is already live, so debug IDs injected here would not match the deployed JavaScript.
  const uploadExitCode = runForStatus("pnpm", [
    "exec",
    "sentry-cli",
    "sourcemap",
    "upload",
    `${process.env.SENTRY_ORG}/${process.env.SENTRY_PROJECT}`,
    outDir,
    "--release",
    releaseName,
    "--strip-common-prefix",
    "--no-rewrite",
    "--no-wait",
  ]);
  if (uploadExitCode !== 0) {
    warnSentryFailure("source map upload", uploadExitCode);
  }
}

function ensureSentryRelease(releaseName) {
  const orgRelease = `${process.env.SENTRY_ORG}/${releaseName}`;
  const existingRelease = spawnSync("pnpm", ["exec", "sentry-cli", "release", "view", orgRelease], {
    stdio: "ignore",
  });

  if (existingRelease.status === 0) {
    return true;
  }

  const createExitCode = runForStatus("pnpm", [
    "exec",
    "sentry-cli",
    "release",
    "create",
    orgRelease,
    "--project",
    process.env.SENTRY_PROJECT,
  ]);
  if (createExitCode !== 0) {
    warnSentryFailure("release creation", createExitCode);
    return false;
  }
  return true;
}

function warnSentryFailure(operation, exitCode) {
  const message = `${operation} exited ${exitCode}; the Worker is deployed without confirmed Sentry source maps`;
  console.warn(`deploy-worker-with-sentry: ${message}`);
  if (process.env.CI === "true") {
    console.warn(`::warning title=Sentry source map upload failed::${message}`);
  }
}

function runForStatus(command, commandArgs) {
  const result = spawnSync(command, commandArgs, { stdio: "inherit" });
  return result.status ?? 1;
}
