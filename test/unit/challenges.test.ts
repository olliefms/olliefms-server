import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { bearerChallenge, resourceMetadataUrl } from "../../src/http/challenges.js";
import {
  credentialsRejected,
  dependencyUnavailable,
  forbidden,
  insufficientScope,
  invalidToken,
  type Problem,
  principalAmbiguous,
  principalDisabled,
  principalNotProvisioned,
  problemHandler,
  unauthenticated,
  userinfoRefused,
  userinfoUnavailable,
} from "../../src/http/problems.js";
import { checkStopWrite, stopWriteRefusal } from "../../src/policy/stopWrite.js";

const METADATA = "https://fleet.example.com/.well-known/oauth-protected-resource";

// The problem as the one mapper answers it, with and without a metadata URL.
async function respond(problem: Problem, resourceMetadata?: string) {
  const app = new Hono<{ Variables: { resourceMetadata?: string } }>();
  app.onError(problemHandler);
  app.get("/", (c) => {
    if (resourceMetadata) c.set("resourceMetadata", resourceMetadata);
    throw problem;
  });
  const res = await app.request("/");
  return {
    status: res.status,
    challenge: res.headers.get("www-authenticate"),
    retryAfter: res.headers.get("retry-after"),
    body: (await res.json()) as Record<string, unknown>,
  };
}

describe("bearerChallenge", () => {
  it("is the bare scheme with no parameter", () => {
    expect(bearerChallenge([])).toBe("Bearer");
    expect(bearerChallenge([["resource_metadata", undefined]])).toBe("Bearer");
  });

  it("quotes each parameter, in order", () => {
    expect(
      bearerChallenge([
        ["error", "invalid_token"],
        ["error_description", "token expired"],
      ]),
    ).toBe('Bearer error="invalid_token", error_description="token expired"');
  });

  it("drops what RFC 6750 keeps out of a value, so a value cannot end its quotes or the header", () => {
    expect(bearerChallenge([["scope", 'a" , error="x\\\r\nSet-Cookie: y\tü\u0000z']])).toBe(
      'Bearer scope="a , error=xSet-Cookie: yz"',
    );
  });
});

describe("resourceMetadataUrl", () => {
  it("is the well-known path on the resource", () => {
    expect(resourceMetadataUrl("https://fleet.example.com")).toBe(METADATA);
  });
});

describe("the challenge of each problem type", () => {
  it.each([
    [METADATA, `Bearer resource_metadata="${METADATA}"`],
    [undefined, "Bearer"],
  ])("unauthenticated, metadata %s: no error parameter", async (metadata, challenge) => {
    const res = await respond(unauthenticated("Sign in required"), metadata);
    expect(res.status).toBe(401);
    expect(res.challenge).toBe(challenge);
    expect(res.body).toEqual({
      type: "https://olliefms.org/problems/unauthenticated",
      title: "Unauthenticated",
      status: 401,
      detail: "Sign in required",
    });
  });

  it.each([
    [METADATA, `, resource_metadata="${METADATA}"`],
    [undefined, ""],
  ])("invalid_token, metadata %s", async (metadata, tail) => {
    const res = await respond(invalidToken("token expired"), metadata);
    expect(res.status).toBe(401);
    expect(res.challenge).toBe(`Bearer error="invalid_token", error_description="token expired"${tail}`);
    expect(res.body.type).toBe("https://olliefms.org/problems/invalid_token");
  });

  it("insufficient_scope names the scope on the wire", async () => {
    const res = await respond(insufficientScope(SCOPE.tripsWrite, "olliefms:"), METADATA);
    expect(res.status).toBe(403);
    expect(res.challenge).toBe(
      `Bearer error="insufficient_scope", scope="olliefms:trips:write", resource_metadata="${METADATA}"`,
    );
    expect(res.body).toEqual({
      type: "https://olliefms.org/problems/insufficient_scope",
      title: "Forbidden",
      status: 403,
      detail: "Requires scope olliefms:trips:write",
      requiredScope: "olliefms:trips:write",
    });
  });

  it("insufficient_scope lists the also-accepted scopes in the body, not in the challenge", async () => {
    const res = await respond(insufficientScope(SCOPE.tripsRead, "p:", [SCOPE.tripsReadSelf]));
    expect(res.challenge).toBe('Bearer error="insufficient_scope", scope="p:trips:read"');
    expect(res.body).toMatchObject({ requiredScope: "p:trips:read", alsoAccepted: ["p:trips:read:self"] });
  });

  it.each([
    ["principal_disabled", principalDisabled()],
    ["principal_not_provisioned", principalNotProvisioned()],
    ["principal_not_provisioned (userinfo)", userinfoRefused()],
    ["principal_ambiguous", principalAmbiguous()],
    ["forbidden", forbidden("no")],
    ["unauthorized (a password or device secret)", credentialsRejected("Invalid username or password")],
  ])("%s has none", async (_name, problem) => {
    expect((await respond(problem, METADATA)).challenge).toBeNull();
  });

  it.each([dependencyUnavailable(7), userinfoUnavailable()])(
    "dependency_unavailable has Retry-After and none",
    async (problem) => {
      const res = await respond(problem, METADATA);
      expect(res.status).toBe(503);
      expect(res.retryAfter).toMatch(/^\d+$/);
      expect(res.challenge).toBeNull();
    },
  );

  it("keeps a rejected password a problem type of its own", async () => {
    const res = await respond(credentialsRejected("Invalid username or password"));
    expect(res.status).toBe(401);
    expect(res.body.type).toBe("https://olliefms.org/problems/unauthorized");
  });
});

describe("a stop-write deny", () => {
  it("answers as any other missing scope", async () => {
    const verdict = checkStopWrite([SCOPE.stopsWriteSelf], { op: "remove" });
    if (!("deny" in verdict)) throw new Error("not denied");
    const res = await respond(stopWriteRefusal(verdict, "olliefms:"), METADATA);
    expect(res.status).toBe(403);
    expect(res.challenge).toBe(
      `Bearer error="insufficient_scope", scope="olliefms:stops:write", resource_metadata="${METADATA}"`,
    );
    expect(res.body).toMatchObject({
      type: "https://olliefms.org/problems/insufficient_scope",
      requiredScope: "olliefms:stops:write",
    });
    expect(res.body).not.toHaveProperty("alsoAccepted");
  });
});
