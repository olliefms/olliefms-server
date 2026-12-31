import { describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { annotateScopes } from "../../src/http/openapiScopes.js";
import type { RouteAuth } from "../../src/policy/credentials.js";

const TABLE: Record<string, RouteAuth> = {
  "GET /open": { kind: "public" },
  "GET /signed-in": { kind: "authenticated" },
  "GET /things/{id}": { kind: "scoped", scopes: [SCOPE.tripsRead, SCOPE.tripsReadSelf] },
  "DELETE /things/{id}": { kind: "scoped", scopes: [SCOPE.usersWrite] },
};

const authOf = (method: string, path: string) => TABLE[`${method} ${path}`];

const document = () => ({
  openapi: "3.1.0",
  info: { title: "t", version: "1" },
  paths: {
    "/open": { get: { operationId: "open" } },
    "/signed-in": { get: { operationId: "signedIn" } },
    "/things/{id}": {
      parameters: [{ name: "id", in: "path" }],
      summary: "Things",
      get: { operationId: "things.read" },
      delete: { operationId: "things.delete" },
    },
  },
});

type Annotated = {
  "x-scope-prefix": string;
  info: { title: string; version: string; description: string };
  paths: Record<string, Record<string, Record<string, unknown>>>;
};

const refusals = { "401": expect.any(Object), "403": expect.any(Object) };

const annotate = (prefix: string, doc: object = document()) =>
  annotateScopes(doc as ReturnType<typeof document>, authOf, prefix) as unknown as Annotated;

describe("annotateScopes", () => {
  it("adds nothing to a public operation", () => {
    expect(annotate("p:").paths["/open"]?.get).toEqual({ operationId: "open" });
  });

  it("gives an operation that needs sign-in and no scope an empty list", () => {
    expect(annotate("p:").paths["/signed-in"]?.get).toEqual({
      operationId: "signedIn",
      responses: refusals,
      security: [{ bearer: [] }],
      "x-required-scopes": [],
    });
  });

  it.each(["fleet.test:", ""])("lists the scopes in wire form with the prefix %j", (prefix) => {
    const out = annotate(prefix);
    expect(out["x-scope-prefix"]).toBe(prefix);
    expect(out.paths["/things/{id}"]?.get).toEqual({
      operationId: "things.read",
      responses: refusals,
      security: [{ bearer: [] }],
      "x-required-scopes": [`${prefix}trips:read`, `${prefix}trips:read:self`],
    });
  });

  it("marks no operation as callable without its scope", () => {
    expect(annotate("p:").paths["/things/{id}"]?.delete).toEqual({
      operationId: "things.delete",
      responses: refusals,
      security: [{ bearer: [] }],
      "x-required-scopes": ["p:users:write"],
    });
  });

  it("leaves path item keys that are not operations alone", () => {
    const item = annotate("p:").paths["/things/{id}"];
    expect(item?.parameters).toEqual([{ name: "id", in: "path" }]);
    expect(item?.summary).toBe("Things");
  });

  it("says in the document that the list is any-of", () => {
    expect(annotate("p:").info.description).toMatch(/any one of/i);
  });

  it("keeps a description the document already has", () => {
    const doc = document();
    const out = annotate("p:", { ...doc, info: { ...doc.info, description: "About." } });
    expect(out.info.description.startsWith("About.\n\n")).toBe(true);
  });

  it("does not change its input", () => {
    const input = document();
    annotate("p:", input);
    expect(input).toEqual(document());
  });

  it("keeps the 401 or 403 a route declares itself, and says there too what a missing scope sends", () => {
    const doc = document();
    const media = (properties: object) => ({
      "application/problem+json": { schema: { type: "object", properties } },
    });
    const own = { description: "Own", content: media({ detail: { type: "string" } }) };
    const paths = {
      ...doc.paths,
      "/signed-in": { get: { operationId: "signedIn", responses: { "403": own } } },
    };
    expect(annotate("p:", { ...doc, paths }).paths["/signed-in"]?.get?.responses).toEqual({
      "401": expect.any(Object),
      "403": {
        description: "Own",
        headers: { "WWW-Authenticate": expect.any(Object) },
        content: media({
          detail: { type: "string" },
          requiredScope: { type: "string" },
          alsoAccepted: { type: "array", items: { type: "string" } },
        }),
      },
    });
  });

  it("keeps the components a document already has beside the security schemes", () => {
    const out = annotate("p:", { ...document(), components: { schemas: { A: {} } } }) as unknown as {
      components: object;
    };
    expect(out.components).toEqual({
      schemas: { A: {} },
      securitySchemes: { bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
    });
  });

  it("throws for an operation with no declared auth requirement", () => {
    const doc = document();
    const extra = { ...doc, paths: { ...doc.paths, "/stray": { post: { operationId: "stray" } } } };
    expect(() => annotate("p:", extra)).toThrow(/POST \/stray/);
  });
});
