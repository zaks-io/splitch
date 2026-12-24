import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readFixtureDevDependencySpecs } from "./convex-consumer-smoke.mjs";

const VALID_DEV_DEPS = {
  "@edge-runtime/vm": "5.0.0",
  "@types/node": "26.1.1",
  convex: "1.43.0",
  "convex-test": "0.0.55",
  typescript: "6.0.3",
  vitest: "4.1.12",
};

function withTempManifest(manifest, fn) {
  const dir = mkdtempSync(join(tmpdir(), "splitch-convex-smoke-test-"));
  try {
    const manifestPath = join(dir, "package.json");
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    return fn(manifestPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("readFixtureDevDependencySpecs reads exact x.y.z specs from fixtures/convex-sdk-consumer/package.json", () => {
  const specs = readFixtureDevDependencySpecs();
  assert.ok(specs.length >= 6);
  for (const spec of specs) {
    assert.match(spec, /^(@[^/]+\/)?[^@]+@\d+\.\d+\.\d+$/u);
  }
});

test("readFixtureDevDependencySpecs rejects caret and other non-exact ranges", () => {
  withTempManifest(
    { devDependencies: { ...VALID_DEV_DEPS, convex: "^1.43.0" } },
    (manifestPath) => {
      assert.throws(
        () => readFixtureDevDependencySpecs(manifestPath),
        /must pin required devDependency "convex" to an exact x\.y\.z version/u,
      );
    },
  );

  withTempManifest(
    { devDependencies: { ...VALID_DEV_DEPS, "extra-tool": "^2.0.0" } },
    (manifestPath) => {
      assert.throws(
        () => readFixtureDevDependencySpecs(manifestPath),
        /must pin devDependency "extra-tool" to an exact x\.y\.z version/u,
      );
    },
  );

  withTempManifest(
    { devDependencies: { ...VALID_DEV_DEPS, vitest: "~4.1.12" } },
    (manifestPath) => {
      assert.throws(
        () => readFixtureDevDependencySpecs(manifestPath),
        /must pin required devDependency "vitest" to an exact x\.y\.z version/u,
      );
    },
  );
});
