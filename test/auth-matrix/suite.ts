// The shared suite: the issuer-dependent cases of plan §7.2, run against one
// real issuer per file. It runs every PR against oidc-provider
// (shared.oidc-provider.test.ts), so it cannot rot between matrix runs, and
// against each container issuer under test/auth-matrix/idps/ when
// AUTH_MATRIX_IDPS names it.
//
// Cases that need forged or time-shifted tokens (expiry and leeway, nbf, alg
// confusion, key rotation, JWKS outage, streams ending at exp) are not here:
// only LocalIssuer and oidc-provider can produce them, and they run every PR.
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setStatus } from "../../src/core/auth/directory.js";
import { adminAudit, principal as principalTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli } from "../helpers/cli.js";
import { type ExternalApp, externalApp, provision } from "../helpers/external.js";
import {
  type IssuerCaps,
  MATRIX_ROLE,
  type MatrixService,
  type MatrixUser,
  matrixEmail,
  type RealIssuer,
} from "./fixture.js";
import { ALL_WIRE, FOREIGN, PREFIX, serviceWire, wire, wireBundle } from "./idps/bundles.js";

const PROBLEM = "https://olliefms.org/problems/";
const METADATA = "http://localhost:3000/.well-known/oauth-protected-resource";
const OLD_ISSUER = "https://old-idp.example.com";

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export function claimsOf(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
}

// The catalog scopes a token's scope claims carry, prefixed, in catalog order.
function tokenScopes(token: string, scopeClaim?: string): string[] {
  const claims = claimsOf(token);
  const names = new Set<string>();
  for (const key of ["scope", "scp", ...(scopeClaim ? [scopeClaim] : [])]) {
    const value = claims[key];
    for (const item of [value].flat()) {
      if (typeof item === "string") for (const name of item.split(" ")) names.add(name);
    }
  }
  return ALL_WIRE.filter((name) => names.has(name));
}

export type IssuerUnderTest = {
  name: string;
  // False: the whole suite is skipped (AUTH_MATRIX_IDPS does not name it).
  enabled: boolean;
  // Known before the issuer starts, so a case it cannot express is skipped, not passed.
  caps: IssuerCaps;
  // The error_description the issuer's ID token is refused with as a bearer:
  // "wrong audience" where its aud is a client id and OIDC_AUDIENCE is the
  // API; where OIDC_AUDIENCE is that client id, the missing client claim.
  idTokenRefusal: string;
  start: () => Promise<RealIssuer>;
  startTimeoutMs?: number;
};

export function describeIssuer({
  name,
  enabled,
  caps,
  idTokenRefusal,
  start,
  startTimeoutMs,
}: IssuerUnderTest) {
  describe.skipIf(!enabled)(`${name} issuer (shared suite)`, () => {
    let t: TestApp;
    let idp: RealIssuer;
    let app: ExternalApp;
    const apps = new Map<string, ExternalApp>();
    // Built once per settings on the one database.
    const appWith = (env: Record<string, string> = {}) => {
      const key = JSON.stringify(env);
      let built = apps.get(key);
      if (!built) {
        built = externalApp(t, idp.issuer, { ...idp.env, ...env });
        apps.set(key, built);
      }
      return built;
    };
    const me = (token: string, on: ExternalApp = app) => on.request("/v1/me", { headers: bearer(token) });
    const subjects = new Map<string, string>();
    const subjectOf = (token: string) => claimsOf(token).sub as string;

    // A user's token for their whole bundle, registered as a principal on first use.
    async function signedIn(user: MatrixUser, scopes = wireBundle(MATRIX_ROLE[user])) {
      const tokens = await idp.userToken(user, scopes);
      const subject = subjectOf(tokens.access);
      if (!subjects.has(user)) {
        subjects.set(user, await provision(t, idp.issuer, subject, { displayName: user }));
      }
      return tokens;
    }

    async function service(client: MatrixService) {
      const token = await idp.serviceToken(client);
      if (!subjects.has(client)) {
        const subject = subjectOf(token);
        const kind = subject === claimsOf(token).client_id ? "service" : "user";
        subjects.set(client, await provision(t, idp.issuer, subject, { kind, displayName: client }));
      }
      return token;
    }

    // The address the issuer reports for a token: its own claims when it
    // carries one, else userinfo's (what the server would ask).
    async function profileOf(access: string): Promise<Record<string, unknown>> {
      const claims = claimsOf(access);
      if (typeof claims.email === "string") return claims;
      const base = idp.issuer.replace(/\/$/, "");
      const discovery = (await (await fetch(`${base}/.well-known/openid-configuration`)).json()) as {
        userinfo_endpoint: string;
      };
      const res = await fetch(discovery.userinfo_endpoint, { headers: bearer(access) });
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    }

    async function expectInvalid(res: Response, description?: string) {
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toMatch(
        /^Bearer error="invalid_token", error_description="/,
      );
      if (description) {
        expect(res.headers.get("www-authenticate")).toContain(`error_description="${description}"`);
      }
      expect(await res.json()).toMatchObject({ type: `${PROBLEM}invalid_token` });
    }

    beforeAll(async () => {
      t = await testApp();
      idp = await start();
      app = appWith();
    }, startTimeoutMs ?? 300_000);

    afterAll(async () => {
      await idp?.stop();
      await t?.stop();
    });

    describe("discovery and keys", () => {
      it("fetches discovery and keys live for the first token", async () => {
        const { access } = await signedIn("owner");
        expect((await me(access)).status).toBe(200);
      });

      it("passes oidc check, which lists the issuer's key algorithms", async () => {
        const res = await cli(t, ["oidc", "check", "--json"], {
          env: { OIDC_ISSUER: idp.issuer, ...idp.env },
        });
        expect(res.code, res.stderr).toBe(0);
        const out = res.json();
        expect(out).toMatchObject({ issuer: idp.issuer, issuerMatches: true });
        expect(out.algorithms.length).toBeGreaterThan(0);
      });
    });

    describe("scopes", () => {
      it("gives the owner exactly the owner bundle, and adds nothing", async () => {
        const { access } = await signedIn("owner");
        expect(tokenScopes(access, idp.env.OIDC_SCOPE_CLAIM)).toEqual(wireBundle("owner"));
        const res = await me(access);
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          scopes: wireBundle("owner"),
          scopePrefix: PREFIX,
          kind: "user",
          issuer: idp.issuer,
        });
      });

      it.skipIf(!caps.bundles)("holds only the driver's bundle, and refuses the rest with 403", async () => {
        const asked = [wire("trips:read:self"), wire("events:read"), wire("trips:read")];
        const { access } = await signedIn("driver", asked);
        expect(tokenScopes(access, idp.env.OIDC_SCOPE_CLAIM)).toEqual([wire("trips:read:self")]);
        expect(await (await me(access)).json()).toMatchObject({ scopes: [wire("trips:read:self")] });
        const events = await app.request("/v1/events", { headers: bearer(access) });
        expect(events.status).toBe(403);
        expect(events.headers.get("www-authenticate")).toBe(
          `Bearer error="insufficient_scope", scope="${wire("events:read")}", resource_metadata="${METADATA}"`,
        );
        expect(await events.json()).toMatchObject({
          type: `${PROBLEM}insufficient_scope`,
          requiredScope: wire("events:read"),
        });
        const dispatcher = await signedIn("dispatcher", asked);
        expect((await app.request("/v1/events", { headers: bearer(dispatcher.access) })).status).toBe(200);
      });

      it.skipIf(!caps.foreignScopes)(
        "ignores a bare name, another API's scope and OpenID scopes",
        async () => {
          const { access } = await signedIn("dispatcher", [wire("events:read"), ...FOREIGN]);
          const granted = JSON.stringify(claimsOf(access));
          // The issuer did grant them: otherwise this case proves nothing.
          for (const name of FOREIGN) expect(granted).toContain(name);
          const body = await (await me(access)).json();
          expect(body.scopes).toEqual([wire("events:read")]);
        },
      );
    });

    describe("service accounts", () => {
      it("are ordinary principals holding the registered scopes", async () => {
        const token = await service("svc-reports");
        const res = await me(token);
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          kind: caps.serviceSubIsClientId ? "service" : "user",
          scopes: serviceWire("svc-reports"),
        });
        expect((await app.request("/v1/events", { headers: bearer(token) })).status).toBe(200);
      });

      it("reach the principals list with users:read", async () => {
        const token = await service("svc-admin");
        expect(await (await me(token)).json()).toMatchObject({ scopes: serviceWire("svc-admin") });
        expect((await app.request("/v1/principals", { headers: bearer(token) })).status).toBe(200);
        const reports = await service("svc-reports");
        expect((await app.request("/v1/principals", { headers: bearer(reports) })).status).toBe(403);
      });

      it.skipIf(!caps.serviceWithoutAudience)("are refused without the API's audience", async () => {
        const token = await idp.serviceToken("svc-reports", { audience: false });
        expect(claimsOf(token).aud ?? []).not.toContain("http://localhost:3000");
        await expectInvalid(await me(token));
      });
    });

    describe("provisioning", () => {
      const rowsFor = async (subject: string) =>
        t.db
          .select()
          .from(principalTable)
          .where(and(eq(principalTable.issuer, idp.issuer), eq(principalTable.subject, subject)));

      it("off: refuses an unregistered person and writes nothing", async () => {
        const { access } = await idp.userToken("newcomer", wireBundle("dispatcher"));
        const res = await me(access);
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ type: `${PROBLEM}principal_not_provisioned` });
        expect(await rowsFor(subjectOf(access))).toEqual([]);
      });

      it("create: makes a principal labelled with the name, else preferred_username, with the token's scopes only", async () => {
        const { access } = await idp.userToken("newcomer", wireBundle("dispatcher"));
        const res = await me(access, appWith({ OIDC_PROVISIONING: "create" }));
        expect(res.status).toBe(200);
        // Userinfo may carry roles or groups; scopes are still the token's.
        expect((await res.json()).scopes).toEqual(tokenScopes(access, idp.env.OIDC_SCOPE_CLAIM));
        const [row] = await rowsFor(subjectOf(access));
        expect(row).toMatchObject({ kind: "user", username: "newcomer", status: "active" });
        // Not every provider here gives a name.
        expect(row?.displayName).toBe(row?.name ?? "newcomer");
      });

      it("link-verified-email: links a local principal by a verified address, keeping its id", async () => {
        const [local] = await t.db
          .insert(principalTable)
          .values({
            kind: "user",
            issuer: OLD_ISSUER,
            subject: "old-verified",
            status: "active",
            displayName: "Verified V",
            email: matrixEmail("verified"),
            emailVerified: true,
          })
          .returning();
        if (!local) throw new Error("no principal");
        const { access } = await idp.userToken("verified", wireBundle("dispatcher"));
        const res = await me(access, appWith({ OIDC_PROVISIONING: "link-verified-email" }));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ id: local.id });
        const [row] = await t.db.select().from(principalTable).where(eq(principalTable.id, local.id));
        expect(row).toMatchObject({ issuer: idp.issuer, subject: subjectOf(access) });
        const audits = await t.db
          .select()
          .from(adminAudit)
          .where(eq(adminAudit.command, "provisioning link"))
          .orderBy(asc(adminAudit.id));
        expect(audits.some((a) => JSON.stringify(a).includes(local.id))).toBe(true);
      });

      it("link-verified-email: never links by an address the issuer has not verified", async () => {
        const [local] = await t.db
          .insert(principalTable)
          .values({
            kind: "user",
            issuer: OLD_ISSUER,
            subject: "old-unverified",
            status: "active",
            displayName: "Unverified U",
            email: matrixEmail("unverified"),
            emailVerified: true,
          })
          .returning();
        if (!local) throw new Error("no principal");
        const { access } = await idp.userToken("unverified", wireBundle("dispatcher"));
        // The issuer does report the address, unverified: otherwise this case proves nothing.
        const reported = await profileOf(access);
        expect(reported.email).toBe(matrixEmail("unverified"));
        expect(reported.email_verified).not.toBe(true);
        const res = await me(access, appWith({ OIDC_PROVISIONING: "link-verified-email" }));
        const [kept] = await t.db.select().from(principalTable).where(eq(principalTable.id, local.id));
        expect(kept).toMatchObject({ issuer: OLD_ISSUER, subject: "old-unverified" });
        if (caps.userinfo) {
          // Userinfo said the address is not verified: a new principal, linked to nothing.
          expect(res.status).toBe(200);
          expect((await res.json()).id).not.toBe(local.id);
          expect(await rowsFor(subjectOf(access))).toHaveLength(1);
        } else {
          // Userinfo refused the API token, so there is no verified address to go on.
          expect(res.status).toBe(403);
          expect(await res.json()).toMatchObject({ type: `${PROBLEM}principal_not_provisioned` });
          expect(await rowsFor(subjectOf(access))).toEqual([]);
        }
      });

      it("disabling a principal refuses its unexpired token at once", async () => {
        const { access } = await signedIn("dispatcher");
        expect((await me(access)).status).toBe(200);
        const id = subjects.get("dispatcher") as string;
        await setStatus(t.db, id, "disabled");
        try {
          const res = await me(access);
          expect(res.status).toBe(403);
          expect(await res.json()).toMatchObject({ type: `${PROBLEM}principal_disabled` });
        } finally {
          await setStatus(t.db, id, "active");
        }
        expect((await me(access)).status).toBe(200);
      });
    });

    describe("refusals", () => {
      it("refuses the ID token as a bearer", async () => {
        const { id } = await signedIn("owner");
        expect(id).not.toBeNull();
        await expectInvalid(await me(id as string), idTokenRefusal);
      });

      it.skipIf(!caps.audienceIsClientId)(
        "refuses a client-id audience under the default OIDC_AUDIENCE",
        async () => {
          const { access } = await signedIn("owner");
          expect((await me(access)).status).toBe(200);
          const { OIDC_AUDIENCE: _audience, ...rest } = idp.env;
          expect(_audience).toBeDefined();
          await expectInvalid(await me(access, externalApp(t, idp.issuer, rest)), "wrong audience");
        },
      );

      it.skipIf(!caps.otherAudience)("refuses a token for another API", async () => {
        if (!idp.otherAudienceToken) throw new Error(`${name} claims otherAudience but mints no such token`);
        const token = await idp.otherAudienceToken();
        expect(claimsOf(token).aud).not.toContain("http://localhost:3000");
        expect(claimsOf(token).sub).toBe(claimsOf((await signedIn("owner")).access).sub);
        await expectInvalid(await me(token));
      });

      it("refuses a token whose payload was changed", async () => {
        const { access } = await signedIn("owner");
        const [header, payload, signature] = access.split(".");
        const claims = claimsOf(access);
        const changed = Buffer.from(JSON.stringify({ ...claims, sub: `${claims.sub}x` })).toString(
          "base64url",
        );
        expect(changed).not.toBe(payload);
        await expectInvalid(await me(`${header}.${changed}.${signature}`));
      });

      it("refuses a client the allow-list does not name", async () => {
        const { access } = await signedIn("owner");
        expect((await me(access)).status).toBe(200);
        await expectInvalid(await me(access, appWith({ OIDC_CLIENT_IDS: "someone-else" })));
      });

      it("refuses an issuer off by a trailing slash", async () => {
        const { access } = await signedIn("owner");
        const other = idp.issuer.endsWith("/") ? idp.issuer.slice(0, -1) : `${idp.issuer}/`;
        await expectInvalid(await me(access, externalApp(t, other, idp.env)));
      });
    });
  });
}
