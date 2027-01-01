import { CompactSign, exportJWK, type FetchImplementation, generateKeyPair } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchSharedJwks,
  JWKS_SHARED_CACHE_TTL_SECONDS,
  remoteJwksSignatureVerifier,
} from "./remote-jwks";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("remote JWKS signature verification", () => {
  it("accepts ES256 only when the caller's profile explicitly allows it", async () => {
    const { privateKey, publicKey } = await generateKeyPair("ES256");
    const kid = "ec-provider-key";
    const publicJwk = await exportJWK(publicKey);
    const fetchJwks = vi.fn(async () => Response.json({ keys: [{ ...publicJwk, kid }] }));
    const token = await new CompactSign(new TextEncoder().encode('{"sub":"provider-user"}'))
      .setProtectedHeader({ alg: "ES256", kid, typ: "secevent+jwt" })
      .sign(privateKey);

    await expect(
      remoteJwksSignatureVerifier(uniqueJwksUri(), {
        fetch: fetchJwks,
        algorithms: ["ES256", "RS256"],
      }).verify(token),
    ).resolves.toBe(true);
    await expect(
      remoteJwksSignatureVerifier(uniqueJwksUri(), { fetch: fetchJwks }).verify(token),
    ).resolves.toBe(false);
  });

  it("reuses the fetched key set and refreshes after a rotated kid", async () => {
    const first = await keypair("first");
    const second = await keypair("second");
    let jwks = first.jwks;
    const fetchJwks = vi.fn(async () => Response.json(jwks));
    vi.stubGlobal("fetch", fetchJwks);
    vi.useFakeTimers({ now: new Date("2026-08-25T12:00:00.000Z") });
    const verifier = remoteJwksSignatureVerifier(uniqueJwksUri());
    const firstToken = await sign(first, { sub: "user_first" });

    await expect(verifier.verify(firstToken)).resolves.toBe(true);
    await expect(verifier.verify(firstToken)).resolves.toBe(true);
    expect(fetchJwks).toHaveBeenCalledOnce();

    jwks = second.jwks;
    vi.advanceTimersByTime(30_001);
    await expect(verifier.verify(await sign(second, { sub: "user_second" }))).resolves.toBe(true);
    expect(fetchJwks).toHaveBeenCalledTimes(2);
  });

  it("verifies against a streamed JWKS response", async () => {
    const trusted = await keypair("streamed");
    const body = new TextEncoder().encode(JSON.stringify(trusted.jwks));
    const split = Math.floor(body.byteLength / 2);
    const fetchJwks = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(body.slice(0, split));
              controller.enqueue(body.slice(split));
              controller.close();
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );
    const verifier = remoteJwksSignatureVerifier(uniqueJwksUri(), { fetch: fetchJwks });

    await expect(verifier.verify(await sign(trusted, { sub: "streamed" }))).resolves.toBe(true);
    expect(fetchJwks).toHaveBeenCalledOnce();
  });
});

describe("remote JWKS shared transport", () => {
  it("uses the Workers subrequest cache for the default transport", async () => {
    const platformFetch = vi.fn(async () => Response.json({ keys: [] }));
    vi.stubGlobal("fetch", platformFetch);
    const headers = new Headers({ accept: "application/json" });
    const signal = new AbortController().signal;

    await fetchSharedJwks("https://jwks.test/.well-known/jwks.json", {
      method: "GET",
      redirect: "manual",
      headers,
      signal,
    });

    expect(platformFetch).toHaveBeenCalledWith("https://jwks.test/.well-known/jwks.json", {
      method: "GET",
      redirect: "manual",
      headers,
      signal,
      cf: {
        cacheEverything: true,
        cacheTtlByStatus: {
          "200": JWKS_SHARED_CACHE_TTL_SECONDS,
          "201-299": 0,
          "300-399": 0,
          "400-599": 0,
        },
      },
    });
  });

  it("uses a caller-supplied fetch without adding shared cache options", async () => {
    const trusted = await keypair("custom-transport");
    const fetchJwks = vi.fn<FetchImplementation>(async () => Response.json(trusted.jwks));
    const verifier = remoteJwksSignatureVerifier(uniqueJwksUri(), { fetch: fetchJwks });

    await expect(verifier.verify(await sign(trusted, { sub: "custom-transport" }))).resolves.toBe(
      true,
    );

    expect(fetchJwks).toHaveBeenCalledOnce();
    expect(fetchJwks.mock.calls[0]?.[1]).not.toHaveProperty("cf");
  });

  /**
   * jose accepts status 200 only, so the rest of 2xx is a fault. Paired with the
   * exact `cacheTtlByStatus` map asserted above, this pins why that map singles
   * out "200" instead of caching the whole 2xx range: a cached 204 would make
   * every isolate in the colo fail auth for the full TTL with no way to refetch.
   */
  it.each([204, 206])("treats the 2xx statuses jose rejects as faults (%i)", async (status) => {
    const trusted = await keypair(`jose-rejects-${status}`);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status })),
    );
    const verifier = remoteJwksSignatureVerifier(uniqueJwksUri());

    await expect(verifier.verify(await sign(trusted, { sub: "valid" }))).rejects.toThrow(
      "Expected 200 OK",
    );
  });

  it("keeps default callers in one resolver partition", async () => {
    const trusted = await keypair("shared-default");
    const uri = uniqueJwksUri();
    const defaultFetch = vi.fn(async () => Response.json(trusted.jwks));
    vi.stubGlobal("fetch", defaultFetch);
    const token = await sign(trusted, { sub: "shared-default" });

    await expect(remoteJwksSignatureVerifier(uri).verify(token)).resolves.toBe(true);
    await expect(remoteJwksSignatureVerifier(uri).verify(token)).resolves.toBe(true);

    expect(defaultFetch).toHaveBeenCalledOnce();
  });
});

describe("remote JWKS resolver isolation and failures", () => {
  it("contains attacker-controlled signature failures but leaves JWKS faults loud", async () => {
    const trusted = await keypair("trusted");
    const attacker = await keypair("attacker");
    const fetchJwks = vi.fn(async () => Response.json(trusted.jwks));
    vi.stubGlobal("fetch", fetchJwks);
    const verifier = remoteJwksSignatureVerifier(uniqueJwksUri());

    const unsupportedCrit = `${encode({ alg: "RS256", crit: ["x-unsupported"], "x-unsupported": 1 })}.${encode({ sub: "forged" })}.sig`;
    await expect(verifier.verify(unsupportedCrit)).resolves.toBe(false);
    expect(fetchJwks).not.toHaveBeenCalled();

    await expect(verifier.verify(await sign(attacker, { sub: "forged" }))).resolves.toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    const unavailable = remoteJwksSignatureVerifier(uniqueJwksUri());
    await expect(unavailable.verify(await sign(trusted, { sub: "valid" }))).rejects.toThrow(
      "Expected 200 OK",
    );
  });

  it("rejects a header nested too deeply to copy, but keeps a transport RangeError loud", async () => {
    const trusted = await keypair("nested");
    const fetchJwks = vi.fn(async () => Response.json(trusted.jwks));
    const verifier = remoteJwksSignatureVerifier(uniqueJwksUri(), { fetch: fetchJwks });
    const depth = 20_000;
    const header = `{"alg":"RS256","kid":"nested","x":${"[".repeat(depth)}${"]".repeat(depth)}}`;
    const nested = `${Buffer.from(header).toString("base64url")}.${encode({ sub: "forged" })}.AAAA`;

    await expect(verifier.verify(nested)).resolves.toBe(false);
    expect(fetchJwks).not.toHaveBeenCalled();

    const failing = remoteJwksSignatureVerifier(uniqueJwksUri(), {
      fetch: async () => {
        throw new RangeError("transport fault");
      },
    });
    await expect(failing.verify(await sign(trusted, { sub: "valid" }))).rejects.toThrow(
      "transport fault",
    );
  });

  it("rejects a token omitting kid when the JWKS contains multiple eligible signing keys", async () => {
    const first = await keypair("rot-1");
    const second = await keypair("rot-2");
    const fetchJwks = vi.fn(async () =>
      Response.json({ keys: [...first.jwks.keys, ...second.jwks.keys] }),
    );
    const verifier = remoteJwksSignatureVerifier(uniqueJwksUri(), { fetch: fetchJwks });

    await expect(verifier.verify(await sign(first, { sub: "with-kid" }))).resolves.toBe(true);
    await expect(
      verifier.verify(await signWithoutKid(first, { sub: "missing-kid" })),
    ).resolves.toBe(false);
    expect(fetchJwks).toHaveBeenCalledOnce();
  });

  it("does not reuse a resolver across two fetch implementations for the same URI", async () => {
    const trusted = await keypair("shared");
    const uri = uniqueJwksUri();
    const fetchA = vi.fn(async () => Response.json(trusted.jwks));
    const fetchB = vi.fn(async () => Response.json(trusted.jwks));
    const token = await sign(trusted, { sub: "shared" });

    await expect(remoteJwksSignatureVerifier(uri, { fetch: fetchA }).verify(token)).resolves.toBe(
      true,
    );
    await expect(remoteJwksSignatureVerifier(uri, { fetch: fetchB }).verify(token)).resolves.toBe(
      true,
    );
    expect(fetchA).toHaveBeenCalledOnce();
    expect(fetchB).toHaveBeenCalledOnce();
  });

  it("keeps the default fetch partition distinct from a custom fetch", async () => {
    const trusted = await keypair("default-partition");
    const uri = uniqueJwksUri();
    const defaultFetch = vi.fn(async () => Response.json(trusted.jwks));
    const customFetch = vi.fn(async () => Response.json(trusted.jwks));
    vi.stubGlobal("fetch", defaultFetch);
    const token = await sign(trusted, { sub: "default-partition" });

    await expect(remoteJwksSignatureVerifier(uri).verify(token)).resolves.toBe(true);
    await expect(
      remoteJwksSignatureVerifier(uri, { fetch: customFetch }).verify(token),
    ).resolves.toBe(true);
    expect(defaultFetch).toHaveBeenCalledOnce();
    expect(customFetch).toHaveBeenCalledOnce();
  });

  it("does not follow a JWKS redirect to another host", async () => {
    const trusted = await keypair("trusted");
    const fetchJwks = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: "https://169.254.169.254/jwks" },
      });
    });
    vi.stubGlobal("fetch", fetchJwks);
    const verifier = remoteJwksSignatureVerifier(uniqueJwksUri());

    await expect(verifier.verify(await sign(trusted, { sub: "valid" }))).rejects.toThrow(
      "Expected 200 OK",
    );
    expect(fetchJwks).toHaveBeenCalledOnce();
    const fetchedUrl = String(fetchJwks.mock.calls.at(0)?.at(0));
    expect(fetchedUrl).toContain("jwks.test");
    expect(fetchedUrl).not.toContain("169.254.169.254");
  });
});

type Keypair = {
  kid: string;
  privateKey: CryptoKey;
  jwks: { keys: Array<JsonWebKey & { kid: string }> };
};

async function keypair(kid: string): Promise<Keypair> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    kid,
    privateKey: pair.privateKey,
    jwks: { keys: [{ ...publicJwk, kid }] },
  };
}

async function sign(pair: Keypair, claims: Record<string, unknown>): Promise<string> {
  return signWithHeader(pair.privateKey, { alg: "RS256", typ: "JWT", kid: pair.kid }, claims);
}

async function signWithoutKid(pair: Keypair, claims: Record<string, unknown>): Promise<string> {
  return signWithHeader(pair.privateKey, { alg: "RS256", typ: "JWT" }, claims);
}

async function signWithHeader(
  privateKey: CryptoKey,
  protectedHeader: Record<string, unknown>,
  claims: Record<string, unknown>,
): Promise<string> {
  const header = encode(protectedHeader);
  const payload = encode(claims);
  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
}

function encode(value: unknown): string {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function base64Url(value: Uint8Array): string {
  return btoa(String.fromCharCode(...value))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function uniqueJwksUri(): string {
  return `https://jwks.test/${crypto.randomUUID()}`;
}
