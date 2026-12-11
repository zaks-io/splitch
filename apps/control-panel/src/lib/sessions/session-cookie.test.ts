import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, expectTypeOf, it } from "vitest";
import { createOAuthState, OAUTH_STATE_COOKIE_NAME } from "#lib/auth/oauth-state";
import {
  LAST_VISITED_COOKIE_NAME,
  serializeLastVisitedCookie,
} from "#lib/sessions/last-visited-scope";
import { setHttpOnlyResponseCookie } from "#lib/sessions/last-visited-scope-cookie";
import { createSession, SESSION_COOKIE_NAME } from "#lib/sessions/session";
import {
  appendHttpOnlyCookie,
  PANEL_COOKIE_ATTRIBUTES,
  type SerializedHttpOnlyCookie,
  serializeHttpOnlyCookie,
} from "#lib/sessions/session-cookie";
import { MemoryKv, NOW, sessionPrincipal } from "#lib/sessions/session-test-harness";

const SRC = fileURLToPath(new URL("../..", import.meta.url));
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Exact two `Set-Cookie` header write sites permitted in the Control Panel.
 * Both take a branded `SerializedHttpOnlyCookie` enforced by TypeScript.
 */
const EXPECTED_SET_COOKIE_SITES = [
  "lib/sessions/last-visited-scope-cookie.ts",
  "lib/sessions/session-cookie.ts",
] as const;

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

function parseFile(file: string, text: string): ts.SourceFile {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
}

function visit(node: ts.Node, onNode: (n: ts.Node) => void): void {
  onNode(node);
  ts.forEachChild(node, (child) => visit(child, onNode));
}

function propertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) {
    return name.expression.text;
  }
  return null;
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

function collectSetCookieLiteralSites(file: string): string[] {
  const rel = relative(file);
  const sf = parseFile(file, readFileSync(file, "utf8"));
  const hits: string[] = [];
  visit(sf, (node) => {
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      node.text.toLowerCase() === "set-cookie"
    ) {
      hits.push(rel);
    }
  });
  return hits;
}

function inspectHandlerProperty(
  rel: string,
  prop: ts.ObjectLiteralElementLike,
  isHandlersObj: boolean,
): string | null {
  if (ts.isSpreadAssignment(prop)) {
    return isHandlersObj ? `${rel}: spread inside handlers` : null;
  }
  const key = propertyNameText(prop.name);
  if (key === null) {
    return isHandlersObj ? `${rel}: dynamic property inside handlers` : null;
  }
  return WRITE_METHODS.has(key) ? rel : null;
}

function routeHandlersWriteFindings(file: string): string[] {
  const rel = relative(file);
  const sf = parseFile(file, readFileSync(file, "utf8"));
  const found = new Set<string>();
  visit(sf, (node) => {
    if (!ts.isObjectLiteralExpression(node)) return;
    const isHandlersObj =
      ts.isPropertyAssignment(node.parent) && propertyNameText(node.parent.name) === "handlers";
    for (const prop of node.properties) {
      const finding = inspectHandlerProperty(rel, prop, isHandlersObj);
      if (finding) found.add(finding);
    }
  });
  return [...found];
}

describe("panel cookie attributes", () => {
  it("pins the exact serializer output and branded cookie write signatures", () => {
    const cookie = serializeHttpOnlyCookie("__probe", "value", { maxAge: 60 });

    expect(cookie).toBe("__probe=value; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=60");
    expect(PANEL_COOKIE_ATTRIBUTES).toEqual(["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]);
    expectTypeOf<string>().not.toExtend<SerializedHttpOnlyCookie>();
    expectTypeOf(serializeHttpOnlyCookie).returns.toEqualTypeOf<SerializedHttpOnlyCookie>();
    expectTypeOf(appendHttpOnlyCookie).parameter(1).toEqualTypeOf<SerializedHttpOnlyCookie>();
    expectTypeOf(setHttpOnlyResponseCookie).parameter(0).toEqualTypeOf<SerializedHttpOnlyCookie>();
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

  it("builds every cookie value through serializeHttpOnlyCookie and pins exact Set-Cookie sites", () => {
    const files = sourceFiles(SRC);
    const constructionViolations = files.flatMap((file) => {
      const rel = relative(file);
      if (rel === "lib/sessions/session-cookie.ts") return [];
      const violation = cookieConstructionViolation(stripComments(readFileSync(file, "utf8")));
      return violation ? [`${rel}: ${violation}`] : [];
    });
    const setCookieSites = files.flatMap(collectSetCookieLiteralSites).sort();

    expect(constructionViolations).toEqual([]);
    expect(setCookieSites).toEqual([...EXPECTED_SET_COOKIE_SITES]);
  });

  it("restricts direct route write handlers to reviewed Origin-guarded routes", () => {
    const routeWriteFiles = sourceFiles(join(SRC, "routes"))
      .flatMap(routeHandlersWriteFindings)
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
