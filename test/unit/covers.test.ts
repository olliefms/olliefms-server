import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { type PrincipalEnv, requireScope } from "../../src/core/auth/principal.js";
import { ALL_SCOPES, covers, SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { problemHandler } from "../../src/http/problems.js";

describe("covers", () => {
  it("matches a scope exactly, from any iterable", () => {
    expect(covers([SCOPE.tripsRead], SCOPE.tripsRead)).toBe(true);
    expect(covers(new Set([SCOPE.tripsReadSelf]), SCOPE.tripsReadSelf)).toBe(true);
    expect(covers([], SCOPE.tripsRead)).toBe(false);
    expect(covers([SCOPE.tripsRead], SCOPE.tripsWrite)).toBe(false);
  });

  it("lets a plain scope satisfy its :self form, from a one-shot iterable too", () => {
    expect(covers([SCOPE.tripsRead], SCOPE.tripsReadSelf)).toBe(true);
    expect(covers(new Set([SCOPE.stopsWrite]).values(), SCOPE.stopsWriteSelf)).toBe(true);
  });

  it("never lets a :self scope satisfy or become the plain one", () => {
    for (const self of ALL_SCOPES.filter((s) => s.endsWith(":self"))) {
      const plain = self.slice(0, -":self".length) as Scope;
      expect(covers([self], plain), self).toBe(false);
    }
  });

  it("does not cross actions or resources, or expand a wildcard", () => {
    expect(covers([SCOPE.tripsRead], SCOPE.stopsReadSelf)).toBe(false);
    expect(covers([SCOPE.stopsRead], SCOPE.stopsWriteSelf)).toBe(false);
    expect(covers(["*", "trips:*"], SCOPE.tripsReadSelf)).toBe(false);
  });
});

describe("requireScope", () => {
  const call = async (held: Scope[], required: Scope) => {
    const app = new Hono<PrincipalEnv>();
    app.onError(problemHandler);
    app.use("*", async (c, next) => {
      c.set("principal", {
        kind: "token",
        principalId: "p1",
        label: "user",
        issuer: "https://idp.example.test",
        subject: "u1",
        clientId: "fleet-web",
        displayName: "u1",
        scopes: held,
        expiresAt: new Date(Date.now() + 60_000),
      });
      await next();
    });
    app.get("/", requireScope(required), (c) => c.text("ok"));
    return (await app.request("/")).status;
  };

  it("refuses a :self holder a route that requires the plain scope", async () => {
    expect(await call([SCOPE.tripsReadSelf], SCOPE.tripsRead)).toBe(403);
  });

  it("admits a plain holder to a route that requires the :self scope", async () => {
    expect(await call([SCOPE.tripsRead], SCOPE.tripsReadSelf)).toBe(200);
    expect(await call([SCOPE.tripsReadSelf], SCOPE.tripsReadSelf)).toBe(200);
  });

  it("answers 403, not 401, to a principal with no scopes", async () => {
    expect(await call([], SCOPE.tripsReadSelf)).toBe(403);
  });
});
