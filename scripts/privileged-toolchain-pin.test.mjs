import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const ACTION_USES = /uses:\s+(\S+)/g;
const FULL_SHA = /^[0-9a-f]{40}$/;
const PRIVILEGED_FILES = [
  ".github/actions/setup-tinybird-cli/action.yml",
  ".github/workflows/cloudflare-publish.yml",
  ".github/workflows/deploy-production.yml",
  ".github/workflows/deploy-shared-preview.yml",
];

const actions = readdirSync(".github/actions", { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => ({
    name: `.github/actions/${entry.name}/action.yml`,
    source: readFileSync(`.github/actions/${entry.name}/action.yml`, "utf8"),
  }));
const workflows = readdirSync(".github/workflows")
  .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
  .map((name) => ({
    name: `.github/workflows/${name}`,
    source: readFileSync(`.github/workflows/${name}`, "utf8"),
  }));
const files = [...actions, ...workflows];

test("every third-party action pin is a full commit SHA with a version comment", () => {
  for (const { name, source } of files) {
    for (const match of source.matchAll(ACTION_USES)) {
      const ref = match[1];
      if (ref.startsWith("./") || ref.startsWith(".github/")) continue;
      const [action, pin] = ref.split("@");
      assert.ok(pin, `${name} uses unpinned ${action}`);
      assert.match(pin, FULL_SHA, `${name} uses ${ref} without a full SHA`);
      const line = source.slice(0, match.index).split("\n").at(-1) ?? "";
      const rest = source.slice(match.index).split("\n")[0] ?? "";
      assert.match(`${line}${rest}`, /# v?\d/, `${name} uses ${ref} without a version comment`);
    }
  }
});

test("pnpm supply-chain quarantine stays strict without release-age exclusions", () => {
  const workspace = readFileSync("pnpm-workspace.yaml", "utf8");

  assert.match(workspace, /^minimumReleaseAge: 4320$/m);
  assert.match(workspace, /^minimumReleaseAgeStrict: true$/m);
  assert.match(workspace, /^minimumReleaseAgeIgnoreMissingTime: false$/m);
  assert.match(workspace, /^blockExoticSubdeps: true$/m);
  assert.doesNotMatch(workspace, /^minimumReleaseAgeExclude:/m);
});

test("privileged workflow and composite files no longer use the mutable installer", () => {
  for (const path of PRIVILEGED_FILES) {
    const source = readFileSync(path, "utf8");
    assert.doesNotMatch(source, /curl[^\n]*\|\s*(?:ba)?sh\b/, `${path} pipes a remote installer`);
    assert.doesNotMatch(source, /astral\.sh\/uv\/install/, `${path} uses the mutable uv installer`);
  }
});

test("every package publish workflow validates live release state before checking or publishing to npm", () => {
  for (const target of ["sdk", "cli", "convex", "cloudflare"]) {
    const path = `.github/workflows/${target}-publish.yml`;
    const source = readFileSync(path, "utf8");
    const validateAt = source.indexOf(`scripts/release/validate-live-publish-state.mjs ${target}`);
    const checkVersionAt = source.indexOf("scripts/release/check-published-version.mjs");
    const npmPublishAt = source.indexOf("npm publish ");

    assert.ok(validateAt !== -1, `${path} does not run validate-live-publish-state.mjs ${target}`);
    assert.ok(checkVersionAt !== -1, `${path} does not run check-published-version.mjs`);
    assert.ok(npmPublishAt !== -1, `${path} does not run npm publish`);
    assert.ok(
      validateAt < checkVersionAt && checkVersionAt < npmPublishAt,
      `${path} must validate live release state before npm version check and npm publish`,
    );
  }
});
