import { createPublicKey, type JsonWebKey } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { CompactSign, exportJWK, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FETCH_FAILURE_BACKOFF_MS,
  type IssuerVerifier,
  JWKS_FRESH_MS,
  JWKS_LAST_GOOD_MS,
  type RemoteJwksOptions,
  remoteIssuerVerifier,
  StaticKeys,
  UNKNOWN_KID_REFETCH_MS,
  usableKey,
  type VerifyResult,
} from "../../src/core/auth/issuer.js";
import type { IssuerConfig } from "../../src/core/auth/issuerConfig.js";
import { LocalIssuer, signingKey } from "./localIssuer.js";

const RESOURCE = "http://localhost:3000";
const START = Date.UTC(2026, 10, 30, 12, 0, 0);

let idp: LocalIssuer;
let clock = START;

beforeAll(async () => {
  idp = await LocalIssuer.start(RESOURCE);
});
afterAll(async () => {
  await idp.stop();
});
beforeEach(async () => {
  clock = START;
  idp.now = START;
  idp.discovery = "ok";
  idp.jwks = "ok";
  idp.extraKeys = [];
  idp.fetches = { discovery: 0, jwks: 0, userinfo: 0, redirectedUserinfo: 0 };
  await idp.rotateKeys();
});

const advance = (ms: number) => {
  clock += ms;
};

function verifier(
  over: Partial<IssuerConfig> = {},
  scopePrefix = "olliefms:",
  remote: Pick<RemoteJwksOptions, "fetch" | "log"> = {},
): IssuerVerifier {
  const config: IssuerConfig = {
    issuer: idp.issuer,
    audiences: [RESOURCE],
    clientIds: [],
    algorithms: ["RS256", "ES256", "PS256", "EdDSA"],
    jwksUri: null,
    clockToleranceSeconds: 60,
    requireAtJwt: false,
    scopeClaim: null,
    ...over,
  };
  return remoteIssuerVerifier(config, {
    scopePrefix,
    now: () => clock,
    fetchTimeoutMs: 300,
    log: () => {},
    ...remote,
  });
}

const refused = (result: VerifyResult) => {
  if (result.ok) throw new Error("the token was accepted");
  return result.error === "invalid_token" ? result.reason : `unavailable:${result.retryAfterSeconds}`;
};
const accepted = (result: VerifyResult) => {
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result)}`);
  return result.token;
};

describe("token validity", () => {
  it("accepts a good token and reads its identity and scopes", async () => {
    const token = accepted(await verifier().verify(await idp.sign({ claims: { sub: "alice" } })));
    expect(token).toEqual({
      issuer: idp.issuer,
      subject: "alice",
      clientId: "fleet-web",
      scopes: ["events:read"],
      issuedAt: new Date(Math.floor(START / 1000) * 1000),
      expiresAt: new Date((Math.floor(START / 1000) + 900) * 1000),
      profile: { email: undefined, emailVerified: undefined, preferredUsername: undefined, name: undefined },
    });
  });

  it("passes the profile claims through unchecked, and nothing else", async () => {
    const claims = {
      sub: "alice",
      email: ["not", "a", "string"],
      email_verified: "true",
      preferred_username: "alice",
      name: 7,
      roles: ["owner"],
    };
    const token = accepted(await verifier().verify(await idp.sign({ claims })));
    expect(token.profile).toEqual({
      email: ["not", "a", "string"],
      emailVerified: "true",
      preferredUsername: "alice",
      name: 7,
    });
    expect(Object.keys(token).sort()).toEqual([
      "clientId",
      "expiresAt",
      "issuedAt",
      "issuer",
      "profile",
      "scopes",
      "subject",
    ]);
  });

  it("refuses alg none before fetching anything", async () => {
    const token = idp.unsigned(
      { alg: "none", kid: idp.current.kid },
      { iss: idp.issuer, sub: "a", aud: RESOURCE, exp: START / 1000 + 900, client_id: "c", scope: "x" },
    );
    expect(refused(await verifier().verify(token))).toBe("algorithm not allowed");
    expect(idp.fetches).toMatchObject({ discovery: 0, jwks: 0 });
  });

  it("refuses HS256 forged with the RSA modulus or the public key as the secret", async () => {
    const v = verifier();
    const n = Buffer.from(idp.current.publicJwk.n as string, "base64url");
    const pem = createPublicKey({ key: idp.current.publicJwk as JsonWebKey, format: "jwk" }).export({
      type: "spki",
      format: "pem",
    }) as string;
    for (const secret of [n, Buffer.from(pem)]) {
      const forged = await new SignJWT({
        iss: idp.issuer,
        sub: "mallory",
        aud: RESOURCE,
        client_id: "fleet-web",
        scope: "olliefms:system:admin",
        exp: START / 1000 + 900,
      })
        .setProtectedHeader({ alg: "HS256", kid: idp.current.kid })
        .sign(secret);
      expect(refused(await v.verify(forged))).toBe("algorithm not allowed");
    }
  });

  it("refuses a tampered payload", async () => {
    const [head, , sig] = (await idp.sign()).split(".");
    const body = Buffer.from(
      JSON.stringify({
        iss: idp.issuer,
        sub: "user-1",
        aud: [RESOURCE],
        client_id: "fleet-web",
        scope: "olliefms:system:admin",
        exp: START / 1000 + 900,
      }),
    ).toString("base64url");
    expect(refused(await verifier().verify(`${head}.${body}.${sig}`))).toBe("invalid signature");
  });

  it("refuses a token signed by a key the issuer does not publish, whatever its header says", async () => {
    const mallory = await signingKey("RS256", idp.current.kid);
    const header = { jwk: mallory.publicJwk, jku: `${idp.issuer}/mallory`, x5u: `${idp.issuer}/mallory` };
    expect(refused(await verifier().verify(await idp.sign({ key: mallory, header })))).toBe(
      "invalid signature",
    );
    const other = await signingKey("RS256", "mallory");
    expect(refused(await verifier().verify(await idp.sign({ key: other, header })))).toBe(
      "unknown signing key",
    );
  });

  it("refuses another issuer, and a trailing slash on either side, before fetching", async () => {
    const v = verifier();
    expect(refused(await v.verify(await idp.sign({ claims: { iss: "https://other.example.com" } })))).toBe(
      "wrong issuer",
    );
    expect(refused(await v.verify(await idp.sign({ claims: { iss: `${idp.issuer}/` } })))).toBe(
      "wrong issuer",
    );
    expect(refused(await verifier({ issuer: `${idp.issuer}/` }).verify(await idp.sign()))).toBe(
      "wrong issuer",
    );
    expect(refused(await v.verify(await idp.sign({ omit: ["iss"] })))).toBe("wrong issuer");
    expect(idp.fetches).toMatchObject({ discovery: 0, jwks: 0 });
  });

  it("refuses an audience for another resource, a missing one and an empty one", async () => {
    const v = verifier();
    expect(refused(await v.verify(await idp.sign({ claims: { aud: "https://other.example.com" } })))).toBe(
      "wrong audience",
    );
    expect(refused(await v.verify(await idp.sign({ claims: { aud: [] } })))).toBe("wrong audience");
    expect(refused(await v.verify(await idp.sign({ omit: ["aud"] })))).toBe("missing required claim");
    // Any configured audience is enough.
    accepted(await v.verify(await idp.sign({ claims: { aud: ["https://other.example.com", RESOURCE] } })));
  });

  it("accepts aud = a client id when that is the configured audience", async () => {
    const v = verifier({ audiences: ["fleet-web"] });
    accepted(await v.verify(await idp.sign({ claims: { aud: "fleet-web" } })));
    expect(refused(await v.verify(await idp.sign()))).toBe("wrong audience");
  });

  it("applies the leeway to exp: 30 s past is accepted, 90 s refused", async () => {
    const v = verifier();
    const now = START / 1000;
    accepted(await v.verify(await idp.sign({ claims: { exp: now - 30 } })));
    expect(refused(await v.verify(await idp.sign({ claims: { exp: now - 90 } })))).toBe("token expired");
  });

  it("applies the leeway to nbf: 30 s ahead is accepted, 90 s refused", async () => {
    const v = verifier();
    const now = START / 1000;
    accepted(await v.verify(await idp.sign({ claims: { nbf: now + 30, iat: now + 30 } })));
    expect(refused(await v.verify(await idp.sign({ claims: { nbf: now + 90, iat: now } })))).toBe(
      "token not yet valid",
    );
  });

  it("refuses an iat further ahead than the leeway", async () => {
    const v = verifier();
    const now = START / 1000;
    accepted(await v.verify(await idp.sign({ omit: ["nbf"], claims: { iat: now + 30 } })));
    expect(refused(await v.verify(await idp.sign({ omit: ["nbf"], claims: { iat: now + 90 } })))).toBe(
      "token issued in the future",
    );
  });

  it("uses the configured tolerance", async () => {
    const now = START / 1000;
    expect(
      refused(
        await verifier({ clockToleranceSeconds: 0 }).verify(await idp.sign({ claims: { exp: now - 1 } })),
      ),
    ).toBe("token expired");
  });

  it.each(["iat", "nbf", "exp"])("calls a %s that is not a number invalid claims", async (claim) => {
    const v = verifier();
    for (const value of ["soon", null, true]) {
      expect(refused(await v.verify(await idp.sign({ claims: { [claim]: value } })))).toBe("invalid claims");
    }
  });

  it("refuses an exp that no Date can hold", async () => {
    const v = verifier();
    // The last second a Date holds, in seconds.
    const last = 8.64e12;
    expect(accepted(await v.verify(await idp.sign({ claims: { exp: last } }))).expiresAt.getTime()).toBe(
      last * 1000,
    );
    for (const exp of [last + 1, 1e20]) {
      expect(refused(await v.verify(await idp.sign({ claims: { exp } })))).toBe("invalid claims");
    }
    // A number too large for JSON.parse, which reads it as Infinity.
    const claims = JSON.stringify({
      iss: idp.issuer,
      sub: "a",
      aud: RESOURCE,
      client_id: "c",
      scope: "",
      exp: 0,
    }).replace('"exp":0', '"exp":1e400');
    const infinite = await new CompactSign(Buffer.from(claims))
      .setProtectedHeader({ alg: "RS256", kid: idp.current.kid })
      .sign(idp.current.privateKey);
    expect(refused(await v.verify(infinite))).toBe("invalid claims");
  });

  it("requires exp and sub", async () => {
    const v = verifier();
    expect(refused(await v.verify(await idp.sign({ omit: ["exp"] })))).toBe("missing required claim");
    expect(refused(await v.verify(await idp.sign({ omit: ["sub"] })))).toBe("missing required claim");
    expect(refused(await v.verify(await idp.sign({ claims: { sub: "" } })))).toBe("missing subject");
    expect(refused(await v.verify(await idp.sign({ claims: { sub: 7 } })))).toBe("missing subject");
  });

  it("requires a kid, and one of bounded length", async () => {
    const v = verifier();
    expect(refused(await v.verify(await idp.sign({ header: { kid: undefined } })))).toBe("missing key id");
    expect(refused(await v.verify(await idp.sign({ header: { kid: "k".repeat(300) } })))).toBe(
      "missing key id",
    );
    expect(refused(await v.verify(await idp.sign({ header: { kid: 5 } })))).toBe("missing key id");
    expect(idp.fetches.jwks).toBe(0);
  });

  it.each([
    ["an opaque token", "2YotnFZFEjr1zCsicMWpAA"],
    ["two parts", "abc.def"],
    ["four parts", "a.b.c.d"],
    ["a header that is not JSON", "bm90IGpzb24.e30.c2ln"],
    ["characters outside base64url", "a+b.c/d.e="],
    ["an empty payload", "eyJhbGciOiJSUzI1NiJ9..c2ln"],
  ])("refuses %s as malformed", async (_name, value) => {
    expect(refused(await verifier().verify(value))).toBe("malformed token");
  });

  it("refuses a bearer over 8 KiB without reading it", async () => {
    expect(refused(await verifier().verify(`${"a".repeat(8 * 1024)}.b.c`))).toBe("token too large");
  });

  it("refuses an algorithm outside OIDC_ALGORITHMS", async () => {
    const ec = await signingKey("ES256", "ec-1");
    idp.publish(ec);
    accepted(await verifier().verify(await idp.sign({ key: ec })));
    expect(refused(await verifier({ algorithms: ["RS256"] }).verify(await idp.sign({ key: ec })))).toBe(
      "algorithm not allowed",
    );
  });

  it.each(["ES256", "PS256", "EdDSA"] as const)("verifies %s", async (alg) => {
    const key = await signingKey(alg, `k-${alg}`);
    idp.publish(key);
    accepted(await verifier().verify(await idp.sign({ key })));
  });

  it("verifies ML-DSA-65 only when OIDC_ALGORITHMS lists it, and only with a key that names it", async () => {
    const key = await signingKey("ML-DSA-65", "pq-1");
    idp.publish(key);
    const algorithms = ["RS256", "ML-DSA-65"] as IssuerConfig["algorithms"];
    accepted(await verifier({ algorithms }).verify(await idp.sign({ key })));
    expect(refused(await verifier().verify(await idp.sign({ key })))).toBe("algorithm not allowed");
    const { alg: _, ...unnamed } = { ...key.publicJwk, kid: "pq-2" };
    idp.extraKeys = [unnamed];
    const token = await idp.sign({ key, header: { kid: "pq-2" } });
    expect(refused(await verifier({ algorithms }).verify(token))).toBe("unknown signing key");
    // A key set that shows a private half is not trusted.
    expect(usableKey({ ...key.publicJwk, priv: "AA" })).toBe(false);
  });

  it("refuses a kid whose key type does not fit the algorithm", async () => {
    const ec = await signingKey("ES256", "ec-2");
    const token = await idp.sign({ key: ec, header: { kid: idp.current.kid } });
    expect(refused(await verifier().verify(token))).toBe("unknown signing key");
  });
});

describe("token type", () => {
  it("refuses an ID token by audience, and by its missing client_id when the audience is the client", async () => {
    const idToken = await idp.sign({
      omit: ["client_id", "scope"],
      header: { typ: "JWT" },
      claims: { aud: "fleet-web", nonce: "n", auth_time: START / 1000 },
    });
    expect(refused(await verifier().verify(idToken))).toBe("wrong audience");
    expect(refused(await verifier({ audiences: ["fleet-web"] }).verify(idToken))).toBe("missing client");
  });

  it("refuses id+jwt and logout+jwt even with every other claim right", async () => {
    for (const typ of ["id+jwt", "application/id+jwt", "logout+jwt", "Logout+JWT"]) {
      expect(refused(await verifier().verify(await idp.sign({ header: { typ } })))).toBe(
        "token type not accepted",
      );
    }
  });

  it("accepts typ JWT, at+jwt or none by default, and only at+jwt when it is required", async () => {
    for (const typ of ["JWT", "at+jwt", undefined])
      accepted(await verifier().verify(await idp.sign({ header: { typ } })));
    const strict = verifier({ requireAtJwt: true });
    accepted(await strict.verify(await idp.sign({ header: { typ: "at+jwt" } })));
    accepted(await strict.verify(await idp.sign({ header: { typ: "application/at+jwt" } })));
    for (const typ of ["JWT", undefined]) {
      expect(refused(await strict.verify(await idp.sign({ header: { typ } })))).toBe(
        "token type not accepted",
      );
    }
  });

  it("requires a scope claim", async () => {
    const v = verifier();
    expect(refused(await v.verify(await idp.sign({ omit: ["scope"] })))).toBe("no scope claim");
    expect(refused(await v.verify(await idp.sign({ claims: { scope: 7 } })))).toBe("malformed scope claim");
    expect(refused(await v.verify(await idp.sign({ claims: { scp: ["a", 1] } })))).toBe(
      "malformed scope claim",
    );
    expect(refused(await v.verify(await idp.sign({ claims: { scope: ["olliefms:events:read"] } })))).toBe(
      "malformed scope claim",
    );
    // An empty scope is a scope claim. It grants nothing.
    expect(accepted(await v.verify(await idp.sign({ claims: { scope: "" } }))).scopes).toEqual([]);
  });

  it("takes the client from client_id, else azp, and refuses neither or both differing", async () => {
    const v = verifier();
    expect(
      accepted(await v.verify(await idp.sign({ omit: ["client_id"], claims: { azp: "app" } }))).clientId,
    ).toBe("app");
    accepted(await v.verify(await idp.sign({ claims: { azp: "fleet-web" } })));
    expect(refused(await v.verify(await idp.sign({ claims: { azp: "other" } })))).toBe("client mismatch");
    expect(refused(await v.verify(await idp.sign({ omit: ["client_id"] })))).toBe("missing client");
    expect(refused(await v.verify(await idp.sign({ claims: { client_id: "" } })))).toBe("missing client");
    expect(refused(await v.verify(await idp.sign({ claims: { client_id: 3 } })))).toBe("missing client");
  });
});

describe("scopes", () => {
  const scopesOf = async (
    claims: Record<string, unknown>,
    over: Partial<IssuerConfig> = {},
    prefix?: string,
  ) =>
    // Sorted here; the verifier returns catalog order.
    [
      ...accepted(await verifier(over, prefix).verify(await idp.sign({ omit: ["scope"], claims }))).scopes,
    ].sort();

  it("reads scope as a string, scp as an array or a string, and their union", async () => {
    expect(await scopesOf({ scope: "olliefms:trips:read olliefms:events:read" })).toEqual([
      "events:read",
      "trips:read",
    ]);
    expect(await scopesOf({ scp: ["olliefms:trips:read", "olliefms:loads:read"] })).toEqual([
      "loads:read",
      "trips:read",
    ]);
    expect(await scopesOf({ scp: "olliefms:trips:read  olliefms:events:read" })).toEqual([
      "events:read",
      "trips:read",
    ]);
    expect(
      await scopesOf({ scope: "olliefms:trips:read", scp: ["olliefms:trips:read", "olliefms:events:read"] }),
    ).toEqual(["events:read", "trips:read"]);
  });

  it("reads OIDC_SCOPE_CLAIM in either shape, and only when it is configured", async () => {
    const over = { scopeClaim: "permissions" };
    expect(await scopesOf({ permissions: ["olliefms:trips:read"] }, over)).toEqual(["trips:read"]);
    expect(await scopesOf({ permissions: "olliefms:trips:read" }, over)).toEqual(["trips:read"]);
    expect(
      refused(await verifier().verify(await idp.sign({ omit: ["scope"], claims: { permissions: ["x"] } }))),
    ).toBe("no scope claim");
  });

  it("keeps only prefixed catalog names", async () => {
    expect(
      await scopesOf({
        scope: [
          "olliefms:trips:read",
          "trips:read",
          "openid",
          "offline_access",
          "other:trips:write",
          "olliefms:*",
          "olliefms:trips:*",
          "olliefms:nope:read",
          "olliefms:olliefms:trips:write",
          "OLLIEFMS:trips:write",
        ].join(" "),
      }),
    ).toEqual(["trips:read"]);
  });

  it("reads plain names with an empty prefix, and only the configured prefix", async () => {
    expect(await scopesOf({ scope: "trips:read olliefms:events:read" }, {}, "")).toEqual(["trips:read"]);
    expect(await scopesOf({ scope: "fleet:trips:read olliefms:events:read" }, {}, "fleet:")).toEqual([
      "trips:read",
    ]);
  });

  it("gives roles and role-like claims no effect", async () => {
    expect(
      await scopesOf({
        scope: "olliefms:events:read owner admin olliefms:owner",
        roles: ["owner"],
        realm_access: { roles: ["owner"] },
        groups: ["owner"],
      }),
    ).toEqual(["events:read"]);
  });
});

describe("clients", () => {
  it("applies the allow-list", async () => {
    const v = verifier({ clientIds: ["fleet-web", "dispatch"] });
    accepted(await v.verify(await idp.sign()));
    expect(refused(await v.verify(await idp.sign({ claims: { client_id: "rogue" } })))).toBe(
      "client not allowed",
    );
  });

  it("refuses client credentials requested without a resource", async () => {
    const token = await idp.mintClientCredentials({
      clientId: "svc",
      scopes: ["olliefms:events:read"],
      resource: null,
    });
    expect(refused(await verifier().verify(token))).toBe("wrong audience");
  });

  it("gives a client-credentials token sub equal to the client", async () => {
    const token = accepted(
      await verifier().verify(
        await idp.mintClientCredentials({ clientId: "svc", scopes: ["olliefms:events:read"] }),
      ),
    );
    expect(token.subject).toBe(token.clientId);
  });
});

describe("discovery and keys", () => {
  it("fetches nothing until a token arrives, then discovery and keys once", async () => {
    const v = verifier();
    expect(idp.fetches).toMatchObject({ discovery: 0, jwks: 0 });
    accepted(await v.verify(await idp.sign()));
    accepted(await v.verify(await idp.sign()));
    expect(idp.fetches).toMatchObject({ discovery: 1, jwks: 1 });
  });

  it("skips discovery with OIDC_JWKS_URI", async () => {
    accepted(await verifier({ jwksUri: idp.jwksUri }).verify(await idp.sign()));
    expect(idp.fetches).toMatchObject({ discovery: 0, jwks: 1 });
  });

  it("is unavailable when discovery names another issuer", async () => {
    idp.discovery = "wrong-issuer";
    expect(refused(await verifier().verify(await idp.sign()))).toMatch(/^unavailable:/);
    expect(idp.fetches.jwks).toBe(0);
  });

  it("refuses a discovered http jwks_uri off loopback without requesting it", async () => {
    idp.discovery = "http-jwks-uri";
    const requested: string[] = [];
    // The outside host would answer with the real keys, so only the URL rule can refuse.
    const reachable: typeof fetch = (input, init) => {
      const url = String(input);
      requested.push(url);
      return fetch(url === "http://keys.example.com/jwks" ? idp.jwksUri : url, init);
    };
    const v = verifier({}, undefined, { fetch: reachable });
    expect(refused(await v.verify(await idp.sign()))).toMatch(/^unavailable:/);
    expect(requested).toEqual([`${idp.issuer}/.well-known/openid-configuration`]);
  });

  describe("an https issuer", () => {
    const issuer = "https://id.example.com";
    // Answers discovery with the given jwks_uri, and that URL with the real keys.
    const serving = (jwksUri: string) => {
      const requested: string[] = [];
      const answer: typeof fetch = async (input) => {
        const url = String(input);
        requested.push(url);
        return url === jwksUri
          ? Response.json({ keys: [idp.current.publicJwk] })
          : Response.json({ issuer, jwks_uri: jwksUri });
      };
      return { requested, fetch: answer };
    };

    it.each([
      "http://127.0.0.1:4000/jwks",
      "http://localhost/jwks",
      "http://[::1]/jwks",
      "http://keys.example.com/jwks",
    ])("refuses the discovered jwks_uri %s without requesting it", async (jwksUri) => {
      const provider = serving(jwksUri);
      const v = verifier({ issuer }, undefined, { fetch: provider.fetch });
      expect(refused(await v.verify(await idp.sign({ claims: { iss: issuer } })))).toMatch(/^unavailable:/);
      expect(provider.requested).toEqual([`${issuer}/.well-known/openid-configuration`]);
    });

    it("takes an https jwks_uri", async () => {
      const provider = serving("https://keys.example.com/jwks");
      const v = verifier({ issuer }, undefined, { fetch: provider.fetch });
      accepted(await v.verify(await idp.sign({ claims: { iss: issuer } })));
    });
  });

  it("keeps a set fresh for five minutes", async () => {
    const v = verifier({ jwksUri: idp.jwksUri });
    accepted(await v.verify(await idp.sign()));
    advance(JWKS_FRESH_MS - 1);
    accepted(await v.verify(await idp.sign()));
    expect(idp.fetches.jwks).toBe(1);
    advance(1);
    accepted(await v.verify(await idp.sign()));
    await vi.waitFor(() => expect(idp.fetches.jwks).toBe(2));
  });

  it("uses the last good set through an outage until it is ten minutes old, then answers unavailable", async () => {
    const v = verifier({ jwksUri: idp.jwksUri });
    accepted(await v.verify(await idp.sign()));
    idp.jwksDown(true);
    advance(JWKS_FRESH_MS);
    accepted(await v.verify(await idp.sign()));
    await vi.waitFor(() => expect(idp.fetches.jwks).toBe(2));
    advance(JWKS_LAST_GOOD_MS - JWKS_FRESH_MS - 1);
    accepted(await v.verify(await idp.sign()));
    advance(1);
    const result = await v.verify(await idp.sign());
    expect(result).toMatchObject({ ok: false, error: "unavailable" });
    if (!result.ok && result.error === "unavailable")
      expect(result.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    idp.jwksDown(false);
    advance(FETCH_FAILURE_BACKOFF_MS);
    accepted(await v.verify(await idp.sign()));
  });

  it("answers unavailable on a cold start with the issuer down, and backs off between attempts", async () => {
    idp.jwksDown(true);
    const v = verifier();
    expect(refused(await v.verify(await idp.sign()))).toMatch(/^unavailable:/);
    expect(refused(await v.verify(await idp.sign()))).toMatch(/^unavailable:/);
    expect(idp.fetches.discovery).toBe(1);
    advance(FETCH_FAILURE_BACKOFF_MS);
    expect(refused(await v.verify(await idp.sign()))).toMatch(/^unavailable:/);
    expect(idp.fetches.discovery).toBe(2);
  });

  it("refuses a bad token without fetching when the issuer is down and nothing is cached", async () => {
    idp.jwksDown(true);
    expect(
      refused(await verifier().verify(await idp.sign({ claims: { iss: "https://x.example.com" } }))),
    ).toBe("wrong issuer");
    expect(idp.fetches).toMatchObject({ discovery: 0, jwks: 0 });
  });

  it.each([
    "redirect",
    "non-authoritative",
    "oversize",
    "non-json",
    "slow",
    "too-many-keys",
    "no-usable-keys",
  ] as const)("treats a key set answer that is %s as unavailable", async (behaviour) => {
    idp.jwks = behaviour;
    expect(refused(await verifier({ jwksUri: idp.jwksUri }).verify(await idp.sign()))).toMatch(
      /^unavailable:/,
    );
  });

  it.each(["redirect", "non-authoritative", "oversize", "non-json", "slow"] as const)(
    "treats a discovery answer that is %s as unavailable",
    async (behaviour) => {
      idp.discovery = behaviour;
      expect(refused(await verifier().verify(await idp.sign()))).toMatch(/^unavailable:/);
      expect(idp.fetches.jwks).toBe(0);
    },
  );

  it("refetches for an unknown kid at most once every 30 seconds, across all kids", async () => {
    const v = verifier({ jwksUri: idp.jwksUri });
    accepted(await v.verify(await idp.sign()));
    const stranger = await signingKey("RS256", "unknown-1");
    const other = await signingKey("RS256", "unknown-2");
    expect(refused(await v.verify(await idp.sign({ key: stranger })))).toBe("unknown signing key");
    expect(idp.fetches.jwks).toBe(2);
    expect(refused(await v.verify(await idp.sign({ key: other })))).toBe("unknown signing key");
    expect(refused(await v.verify(await idp.sign({ key: stranger })))).toBe("unknown signing key");
    expect(idp.fetches.jwks).toBe(2);
    advance(UNKNOWN_KID_REFETCH_MS);
    expect(refused(await v.verify(await idp.sign({ key: other })))).toBe("unknown signing key");
    expect(idp.fetches.jwks).toBe(3);
  });

  it("answers an unknown kid with 401, not 503, when the set is usable but the refetch fails", async () => {
    const v = verifier({ jwksUri: idp.jwksUri });
    accepted(await v.verify(await idp.sign()));
    idp.jwksDown(true);
    const stranger = await signingKey("RS256", "unknown-3");
    expect(refused(await v.verify(await idp.sign({ key: stranger })))).toBe("unknown signing key");
  });

  it("follows a key rotation through the unknown-kid refetch", async () => {
    const v = verifier({ jwksUri: idp.jwksUri });
    const before = await idp.sign();
    accepted(await v.verify(before));
    await idp.rotateKeys();
    accepted(await v.verify(await idp.sign()));
    // The old key left the set, and the refreshed cache no longer holds it.
    expect(refused(await v.verify(before))).toBe("unknown signing key");
  });

  it("fetches once for many concurrent requests", async () => {
    const v = verifier();
    const token = await idp.sign();
    const results = await Promise.all(Array.from({ length: 20 }, () => v.verify(token)));
    for (const result of results) accepted(result);
    expect(idp.fetches).toMatchObject({ discovery: 1, jwks: 1 });
  });

  it("drops keys that are private, symmetric, for encryption or without a kid", async () => {
    const priv = await signingKey("RS256", "with-private");
    const exported = await exportJWK(priv.privateKey);
    const enc = await signingKey("RS256", "for-encryption");
    const noKid = await signingKey("RS256", "no-kid");
    idp.extraKeys = [
      { ...exported, kid: "with-private", alg: "RS256" },
      { ...enc.publicJwk, use: "enc" },
      { ...noKid.publicJwk, kid: undefined },
      { kty: "oct", kid: "shared", k: Buffer.from("secret").toString("base64url") },
    ];
    const v = verifier({ jwksUri: idp.jwksUri });
    accepted(await v.verify(await idp.sign()));
    expect(refused(await v.verify(await idp.sign({ key: priv })))).toBe("unknown signing key");
    expect(refused(await v.verify(await idp.sign({ key: enc })))).toBe("unknown signing key");
    const hs = await new SignJWT({ iss: idp.issuer, sub: "a", aud: RESOURCE, exp: START / 1000 + 900 })
      .setProtectedHeader({ alg: "HS256", kid: "shared" })
      .sign(Buffer.from("secret"));
    expect(refused(await v.verify(hs))).toBe("algorithm not allowed");
  });
});

describe("which published keys are used", () => {
  const lookup = async (jwk: object, alg: "RS256" | "PS256") =>
    (await new StaticKeys([jwk]).lookup(idp.current.kid, alg)).kind;

  // Asked of the key source: jose's own key selection would hide a missing check.
  it("takes a key with use sig or no use, and no other", async () => {
    const key = idp.current.publicJwk;
    expect(await lookup(key, "RS256")).toBe("keys");
    expect(await lookup({ ...key, use: undefined }, "RS256")).toBe("keys");
    for (const use of ["enc", "other", ""])
      expect(await lookup({ ...key, use }, "RS256"), use).toBe("unknown");
  });

  it("refuses a key whose own alg is not the token's", async () => {
    const key = idp.current.publicJwk;
    expect(await lookup(key, "PS256")).toBe("unknown");
    expect(await lookup({ ...key, alg: undefined }, "PS256")).toBe("keys");
  });
});

describe("a stale key set that is still usable", () => {
  // The first request is answered at once, later ones only after release().
  function heldIssuer() {
    let keys = [idp.current.publicJwk];
    let calls = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const answer: typeof fetch = async () => {
      if (++calls > 1) await gate;
      return Response.json({ keys });
    };
    return {
      fetch: answer,
      calls: () => calls,
      release: () => release(),
      publishCurrent: () => {
        keys = [idp.current.publicJwk];
      },
    };
  }

  const within = <T>(ms: number, work: Promise<T>) =>
    Promise.race([work, sleep(ms, "still waiting" as const, { ref: false })]);

  it("verifies against it at once while one refresh runs, then uses the new set", async () => {
    const issuer = heldIssuer();
    const v = verifier({ jwksUri: idp.jwksUri }, undefined, { fetch: issuer.fetch });
    const before = await idp.sign();
    accepted(await v.verify(before));
    advance(JWKS_FRESH_MS);
    const started = performance.now();
    const results = await within(1_000, Promise.all([v.verify(before), v.verify(before)]));
    expect(performance.now() - started).toBeLessThan(100);
    if (results === "still waiting") throw new Error("verify waited for the refresh");
    for (const result of results) accepted(result);
    expect(issuer.calls()).toBe(2);

    await idp.rotateKeys();
    issuer.publishCurrent();
    issuer.release();
    await sleep(20);
    accepted(await v.verify(await idp.sign()));
    expect(issuer.calls()).toBe(2);
    expect(refused(await v.verify(before))).toBe("unknown signing key");
  });

  it("lets every request with a new kid wait for the refresh already running", async () => {
    const issuer = heldIssuer();
    const v = verifier({ jwksUri: idp.jwksUri }, undefined, { fetch: issuer.fetch });
    accepted(await v.verify(await idp.sign()));
    advance(JWKS_FRESH_MS);
    await idp.rotateKeys();
    issuer.publishCurrent();
    const token = await idp.sign();
    const pending = Promise.all([v.verify(token), v.verify(token), v.verify(token)]);
    await sleep(20);
    issuer.release();
    for (const result of await pending) accepted(result);
    expect(issuer.calls()).toBe(2);
  });

  it("handles a refresh that fails, even in the log, and backs off", async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      let calls = 0;
      const failing: typeof fetch = async () => {
        if (++calls > 1) throw new Error("down");
        return Response.json({ keys: [idp.current.publicJwk] });
      };
      const log = vi.fn(() => {
        throw new Error("the log failed");
      });
      const v = verifier({ jwksUri: idp.jwksUri }, undefined, { fetch: failing, log });
      const token = await idp.sign();
      const verifyThenSettle = async () => {
        accepted(await v.verify(token));
        await sleep(20);
      };
      await verifyThenSettle();
      advance(JWKS_FRESH_MS);
      await verifyThenSettle();
      expect(calls).toBe(2);
      expect(log).toHaveBeenCalledTimes(1);
      advance(FETCH_FAILURE_BACKOFF_MS - 1);
      await verifyThenSettle();
      expect(calls).toBe(2);
      advance(1);
      await verifyThenSettle();
      expect(calls).toBe(3);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });
});
