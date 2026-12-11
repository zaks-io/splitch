import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, expectTypeOf, it } from "vitest";
import { createOAuthState, OAUTH_STATE_COOKIE_NAME } from "#lib/auth/oauth-state";
import {
  LAST_VISITED_COOKIE_NAME,
  serializeLastVisitedCookie,
} from "#lib/sessions/last-visited-scope";
import { createSession, SESSION_COOKIE_NAME } from "#lib/sessions/session";
import {
  PANEL_COOKIE_ATTRIBUTES,
  type SerializedHttpOnlyCookie,
  serializeHttpOnlyCookie,
} from "#lib/sessions/session-cookie";
import { MemoryKv, NOW, sessionPrincipal } from "#lib/sessions/session-test-harness";

const SRC = fileURLToPath(new URL("../..", import.meta.url));

/**
 * Approved files permitted to write a `Set-Cookie` header directly.
 * All cookie values still originate from `serializeHttpOnlyCookie`.
 */
const APPROVED_SET_COOKIE_WRITERS = new Set([
  "lib/sessions/session-cookie.ts",
  "lib/sessions/session-functions.ts",
  "lib/sessions/last-visited-scope-cookie.ts",
]);

/**
 * Direct route write handlers that ride the `__session` cookie.
 * SameSite=Lax still sends `__session` from sibling `*.splitch.dev` origins, so
 * every route below enforces same-origin `Origin` via `rejectCrossOriginWrite`
 * (`panel-csrf.ts`) and has dedicated cross-origin 403 behavioral tests.
 * `createServerFn` POSTs are covered globally by `src/start.test.ts`.
 */
const REVIEWED_ROUTE_WRITE_HANDLERS = [
  "routes/auth.logout.ts",
  "routes/claim.consent.$attemptId.tsx",
] as const;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry)) return [];
    return [path];
  });
}

function relative(path: string): string {
  return path.slice(SRC.length).replaceAll(sep, "/");
}

function stripComments(source: string): string {
  return source.replaceAll(/\/\*[\s\S]*?\*\//g, "").replaceAll(/^[ \t]*\/\/.*$/gm, "");
}

/** Hardcoded expected attributes — not the constant under test (B6). */
function assertCookieAttributes(cookie: string, cookieName: string): void {
  expect(cookie, `${cookieName}: must be HttpOnly`).toContain("HttpOnly");
  expect(cookie, `${cookieName}: must be Secure`).toContain("Secure");
  expect(cookie, `${cookieName}: must be SameSite=Lax (site CSRF boundary)`).toContain(
    "SameSite=Lax",
  );
  expect(cookie, `${cookieName}: must include Path=/`).toContain("Path=/");
  expect(cookie, `${cookieName}: must set Max-Age`).toMatch(/Max-Age=\d+/);
  expect(cookie, `${cookieName}: must not set Domain (host-only)`).not.toMatch(/Domain=/i);
  expect(cookie, `${cookieName}: SameSite=None would make panel writes forgeable`).not.toMatch(
    /SameSite=None/i,
  );
  expect(cookie, `${cookieName}: must not drift to SameSite=Strict`).not.toMatch(
    /SameSite=Strict/i,
  );
}

function cookieConstructionViolation(source: string): string | null {
  if (/(?:set-cookie|Set-Cookie)\s*["']\s*,\s*[`"'][^`"']*=/.test(source)) {
    return "inline Set-Cookie header value";
  }
  if (
    /[`"'](?:__)?[A-Za-z][\w-]*=(?:\$\{[^}]+\}|[^`'";\n]+)(?:;[^`"'\n]*)?(?:Path|Max-Age|SameSite|HttpOnly|Secure|Domain)\b/i.test(
      source,
    )
  ) {
    return "cookie value construction with attributes";
  }
  if (/[`"'](?:__)?[A-Za-z][\w-]*=[^`'";\n]*;\s*Path\s*=/i.test(source)) {
    return "cookie value with Path=";
  }
  if (/(?:SameSite\s*=|Max-Age\s*=|; HttpOnly\b|"HttpOnly"|'HttpOnly')/.test(source)) {
    return "protective cookie attribute literal";
  }
  if (/\bas\s+SerializedHttpOnlyCookie\b/.test(source)) {
    return "SerializedHttpOnlyCookie brand cast outside serializer";
  }
  return null;
}

function fileCookieViolations(file: string): string[] {
  const rel = relative(file);
  const source = stripComments(readFileSync(file, "utf8"));
  const violations: string[] = [];

  if (rel !== "lib/sessions/session-cookie.ts") {
    const construction = cookieConstructionViolation(source);
    if (construction) violations.push(`${rel}: ${construction}`);
  }
  if (!APPROVED_SET_COOKIE_WRITERS.has(rel) && /["'`]set-cookie["'`]/i.test(source)) {
    violations.push(`${rel}: raw Set-Cookie header reference outside approved writers`);
  }
  return violations;
}

describe("panel cookie attributes", () => {
  it("pins the exact serializer output including host-only (no Domain)", () => {
    const cookie = serializeHttpOnlyCookie("__probe", "value", { maxAge: 60 });

    expect(cookie).toBe("__probe=value; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=60");
    expect(PANEL_COOKIE_ATTRIBUTES).toEqual(["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]);
    expectTypeOf<string>().not.toExtend<SerializedHttpOnlyCookie>();
    expectTypeOf(serializeHttpOnlyCookie).returns.toEqualTypeOf<SerializedHttpOnlyCookie>();
  });

  it("applies the same attributes to every cookie the panel sets", async () => {
    const kv = new MemoryKv();
    const session = await createSession(kv.namespace(), sessionPrincipal(), NOW);
    const oauth = await createOAuthState(kv.namespace(), "/", NOW);
    const lastVisited = serializeLastVisitedCookie({ v: 1, actor: "user_1", orgs: {} });

    assertCookieAttributes(session.cookie, SESSION_COOKIE_NAME);
    assertCookieAttributes(oauth.cookie, OAUTH_STATE_COOKIE_NAME);
    assertCookieAttributes(lastVisited, LAST_VISITED_COOKIE_NAME);
  });

  it("builds every cookie value through serializeHttpOnlyCookie and restricts Set-Cookie writes", () => {
    expect(sourceFiles(SRC).flatMap(fileCookieViolations)).toEqual([]);
  });

  it("restricts direct route write handlers to reviewed Origin-guarded routes", () => {
    const routeWriteFiles = sourceFiles(join(SRC, "routes"))
      .filter((file) =>
        /\b(?:POST|PUT|PATCH|DELETE)\s*(?::|\()/.test(stripComments(readFileSync(file, "utf8"))),
      )
      .map(relative)
      .sort();

    expect(routeWriteFiles).toEqual([...REVIEWED_ROUTE_WRITE_HANDLERS].sort());

    for (const impl of ["lib/auth/logout.ts", "lib/claims/claim-consent.ts"]) {
      const source = stripComments(readFileSync(join(SRC, impl), "utf8"));
      expect(source, `${impl} must enforce rejectCrossOriginWrite`).toContain(
        "rejectCrossOriginWrite(",
      );
    }
  });
});
