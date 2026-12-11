import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const RELEASE_SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;

const { checkPublishedVersion } = await import(
  pathToFileURL(path.join(repoRoot, "scripts/release/check-published-version.mjs")).href
);
const { validatePublishContext } = await import(
  pathToFileURL(path.join(repoRoot, "scripts/release/validate-publish-context.mjs")).href
);
const { validateLivePublishState } = await import(
  pathToFileURL(path.join(repoRoot, "scripts/release/validate-live-publish-state.mjs")).href
);
const { isReleasePublished } = (await import(
  pathToFileURL(path.join(repoRoot, "scripts/release/check-release-published.mjs")).href
)) as { isReleasePublished: (options: Record<string, unknown>) => Promise<boolean> };

const TARGETS = [
  {
    targetKey: "sdk",
    label: "SDK",
    packageName: "@splitch/sdk",
    packageDir: "packages/sdk",
    tagPrefix: "sdk-v",
  },
  {
    targetKey: "cli",
    label: "CLI",
    packageName: "@splitch/cli",
    packageDir: "apps/cli",
    tagPrefix: "cli-v",
  },
  {
    targetKey: "convex",
    label: "CONVEX",
    packageName: "@splitch/convex",
    packageDir: "packages/convex",
    tagPrefix: "convex-v",
  },
  {
    targetKey: "cloudflare",
    label: "CLOUDFLARE",
    packageName: "@splitch/cloudflare",
    packageDir: "packages/cloudflare",
    tagPrefix: "cloudflare-v",
  },
] as const;

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const OTHER_COMMIT = "fedcba9876543210fedcba9876543210fedcba98";

describe.each(TARGETS)(
  "$targetKey release and publish scripts",
  ({ targetKey, label, packageName, packageDir, tagPrefix }) => {
    const manifest = JSON.parse(
      readFileSync(path.join(repoRoot, packageDir, "package.json"), "utf8"),
    ) as { version: string; repository?: { url?: string; directory?: string } };
    const releaseTag = `${tagPrefix}${manifest.version}`;

    it("declares trusted-publisher repository identity and resolves its version tag", () => {
      expect(manifest.version).toMatch(RELEASE_SEMVER_PATTERN);
      expect(manifest.repository).toEqual({
        type: "git",
        url: "git+https://github.com/zaks-io/splitch.git",
        directory: packageDir,
      });
      const output = execFileSync(
        "node",
        ["scripts/release/resolve-version.mjs", targetKey, repoRoot],
        { cwd: repoRoot, encoding: "utf8" },
      );
      expect(JSON.parse(output)).toEqual({
        version: manifest.version,
        tag: releaseTag,
        packageName,
      });
    });

    it("stages a stamped dist and refuses an unstamped checkout", () => {
      const output = execFileSync(
        "node",
        ["scripts/release/check-prepare-artifacts-contract.mjs", targetKey, repoRoot],
        { cwd: repoRoot, encoding: "utf8" },
      );
      expect(output.trim()).toBe("prepare-artifacts contract check passed");
    }, 60_000);
  },
);

describe.each(TARGETS)(
  "$targetKey publish validation scripts",
  ({ targetKey, packageDir, tagPrefix }) => {
    const manifest = JSON.parse(
      readFileSync(path.join(repoRoot, packageDir, "package.json"), "utf8"),
    ) as { version: string };
    const releaseTag = `${tagPrefix}${manifest.version}`;

    it("validates live release state and fails closed on SHA, visibility, or immutability mismatch", async () => {
      const env = {
        GITHUB_SHA: COMMIT,
        GITHUB_REPOSITORY: "zaks-io/splitch",
        GITHUB_TOKEN: "ephemeral-github-token",
        RELEASE_TAG: releaseTag,
      };
      const validRelease = {
        tag_name: releaseTag,
        draft: false,
        prerelease: false,
        immutable: true,
        published_at: "2026-07-17T00:00:00Z",
        target_commitish: COMMIT,
      };
      const fetcher = (repository: object, release: object) => async (url: string) => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify(url.endsWith(`/releases/tags/${releaseTag}`) ? release : repository),
      });
      const opts = (repository: object, release: object, peeled = COMMIT) => ({
        fetcher: fetcher(repository, release),
        head: () => COMMIT,
        peeledTag: () => peeled,
      });

      const ok = await validateLivePublishState(
        targetKey,
        repoRoot,
        env,
        opts({ private: false, visibility: "public" }, validRelease),
      );
      expect(ok.remote_peeled_tag).toBe(COMMIT);

      await expect(
        validateLivePublishState(
          targetKey,
          repoRoot,
          env,
          opts(
            { private: false, visibility: "public" },
            { ...validRelease, target_commitish: OTHER_COMMIT },
          ),
        ),
      ).rejects.toThrow("live release source SHAs disagree");
      await expect(
        validateLivePublishState(
          targetKey,
          repoRoot,
          env,
          opts({ private: false, visibility: "public" }, validRelease, OTHER_COMMIT),
        ),
      ).rejects.toThrow("live release source SHAs disagree");
      await expect(
        validateLivePublishState(
          targetKey,
          repoRoot,
          env,
          opts({ private: true, visibility: "private" }, validRelease),
        ),
      ).rejects.toThrow("not publicly visible");
      for (const bad of [
        { prerelease: true, immutable: true },
        { prerelease: false, immutable: false },
      ]) {
        await expect(
          validateLivePublishState(
            targetKey,
            repoRoot,
            env,
            opts({ private: false, visibility: "public" }, { ...validRelease, ...bad }),
          ),
        ).rejects.toThrow("not a published immutable release");
      }
    });
  },
);

describe.each(TARGETS)(
  "$targetKey publish context and npm version check",
  ({ targetKey, label, packageName, packageDir, tagPrefix }) => {
    const manifest = JSON.parse(
      readFileSync(path.join(repoRoot, packageDir, "package.json"), "utf8"),
    ) as { version: string };
    const releaseTag = `${tagPrefix}${manifest.version}`;

    it("validates publish context against immutable tag commits and visibility", () => {
      const env = {
        REPOSITORY_PRIVATE: "false",
        RELEASE_TAG: releaseTag,
        RELEASE_TARGET_COMMITISH: COMMIT,
        GITHUB_REF: `refs/tags/${releaseTag}`,
        GITHUB_SHA: COMMIT,
      };
      const resolveCommit = (ref: string) =>
        ref === `refs/tags/${releaseTag}` || ref === "HEAD" || ref === COMMIT
          ? COMMIT
          : OTHER_COMMIT;

      expect(validatePublishContext(targetKey, repoRoot, env, resolveCommit)).toMatchObject({
        packageName,
        version: manifest.version,
        releaseTag,
        tagSha: COMMIT,
      });
      expect(() =>
        validatePublishContext(
          targetKey,
          repoRoot,
          { ...env, RELEASE_TARGET_COMMITISH: "main" },
          resolveCommit,
        ),
      ).toThrow("release target commitish must be a full commit SHA");
      expect(() =>
        validatePublishContext(
          targetKey,
          repoRoot,
          { ...env, RELEASE_TARGET_COMMITISH: OTHER_COMMIT },
          resolveCommit,
        ),
      ).toThrow("differs from release tag commit");
      expect(() =>
        validatePublishContext(
          targetKey,
          repoRoot,
          { ...env, REPOSITORY_PRIVATE: "true" },
          resolveCommit,
        ),
      ).toThrow(`refusing ${label} trusted publishing`);
      expect(() =>
        validatePublishContext(
          targetKey,
          repoRoot,
          {
            ...env,
            RELEASE_TAG: `${targetKey}-v9.9.9`,
            GITHUB_REF: `refs/tags/${targetKey}-v9.9.9`,
          },
          resolveCommit,
        ),
      ).toThrow(`does not match expected ${label} tag`);
    });

    it("checks exact immutable npm version publication", () => {
      expect(
        checkPublishedVersion({
          targetKey,
          version: "0.1.0",
          run: () => ({ status: 0, stdout: '"0.1.0"\n', stderr: "" }),
        }),
      ).toBe(true);
      expect(
        checkPublishedVersion({
          targetKey,
          version: "0.1.0",
          run: () => ({ status: 1, stdout: "", stderr: "npm ERR! code E404" }),
        }),
      ).toBe(false);
      expect(() =>
        checkPublishedVersion({
          targetKey,
          version: "0.1.0",
          run: () => ({ status: 0, stdout: '"0.1.1"\n', stderr: "" }),
        }),
      ).toThrow("refusing an ambiguous result");
    });
  },
);

describe("already-released detection and target argument validation", () => {
  const base = { tag: "cli-v9.9.9", repository: "zaks-io/splitch", token: "t" };
  const respond = (status: number, body?: unknown) =>
    (async () => ({
      status,
      ok: status >= 200 && status < 300,
      json: async () => body,
    })) as unknown as typeof fetch;

  it("distinguishes missing, draft, published, and failing release lookups", async () => {
    await expect(isReleasePublished({ ...base, fetchImpl: respond(404) })).resolves.toBe(false);
    await expect(
      isReleasePublished({ ...base, fetchImpl: respond(200, { draft: true }) }),
    ).resolves.toBe(false);
    await expect(
      isReleasePublished({ ...base, fetchImpl: respond(200, { draft: false }) }),
    ).resolves.toBe(true);
    await expect(isReleasePublished({ ...base, fetchImpl: respond(500) })).rejects.toThrow(
      /HTTP 500/,
    );
  });

  it.each([{ args: [] }, { args: ["unknown"] }])(
    "fails loudly for invalid resolve-version args $args",
    ({ args }) => {
      expect(() =>
        execFileSync("node", ["scripts/release/resolve-version.mjs", ...args], {
          cwd: repoRoot,
          encoding: "utf8",
          stdio: "pipe",
        }),
      ).toThrow(/release target is required|unknown release target/);
    },
  );
});
