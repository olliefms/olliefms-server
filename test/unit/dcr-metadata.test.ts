import { describe, expect, it } from "vitest";
import { parseRegistration, readsAsInstance } from "../../src/idp/dcr.js";

// The RFC 7591 metadata a self-registering client may send, and what is made
// of it (src/idp/dcr.ts): a public code-flow client, never anything more.

const ALLOWED = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "olliefms:trips:read",
  "olliefms:stops:read",
];
const REDIRECT = "https://app.example.com/cb";

const ok = (body: unknown) => {
  const parsed = parseRegistration(body, ALLOWED);
  if (!parsed.ok) throw new Error(`refused: ${parsed.error} ${parsed.description}`);
  return parsed.registration;
};
const refused = (body: unknown) => {
  const parsed = parseRegistration(body, ALLOWED);
  if (parsed.ok) throw new Error("accepted");
  return parsed.error;
};

describe("parseRegistration", () => {
  it("makes a public client of the allowed fields, with every allowed scope by default", () => {
    expect(ok({ redirect_uris: [REDIRECT], client_name: "  Notes  " })).toEqual({
      name: "Notes",
      redirectUris: [REDIRECT],
      postLogoutRedirectUris: [],
      scopes: ["olliefms:trips:read", "olliefms:stops:read"],
    });
  });

  it("keeps only allowed scopes, and refuses a request with no API scope left", () => {
    expect(
      ok({ redirect_uris: [REDIRECT], scope: "openid olliefms:trips:read olliefms:users:write x" }).scopes,
    ).toEqual(["olliefms:trips:read"]);
    expect(refused({ redirect_uris: [REDIRECT], scope: "openid profile olliefms:system:admin" })).toBe(
      "invalid_client_metadata",
    );
  });

  it("ignores unknown and dangerous fields", () => {
    const made = ok({
      redirect_uris: [REDIRECT],
      jwks_uri: "https://evil.example.com/jwks",
      backchannel_logout_uri: "https://evil.example.com/bc",
      skip_consent: true,
      logo_uri: "https://evil.example.com/logo.png",
      client_secret: "x",
      software_statement: "y",
      require_pkce: false,
    });
    expect(Object.keys(made).sort()).toEqual(["name", "postLogoutRedirectUris", "redirectUris", "scopes"]);
  });

  it("refuses a confidential method, other grants, other response types and a bad application type", () => {
    for (const method of ["client_secret_basic", "client_secret_post", "private_key_jwt"]) {
      expect(refused({ redirect_uris: [REDIRECT], token_endpoint_auth_method: method })).toBe(
        "invalid_client_metadata",
      );
    }
    expect(ok({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" })).toBeTruthy();
    for (const grants of [
      ["client_credentials"],
      ["authorization_code", "client_credentials"],
      ["refresh_token"],
      ["implicit"],
    ]) {
      expect(refused({ redirect_uris: [REDIRECT], grant_types: grants })).toBe("invalid_client_metadata");
    }
    expect(
      ok({ redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"] }),
    ).toBeTruthy();
    expect(refused({ redirect_uris: [REDIRECT], response_types: ["token"] })).toBe("invalid_client_metadata");
    expect(refused({ redirect_uris: [REDIRECT], response_types: ["code", "token"] })).toBe(
      "invalid_client_metadata",
    );
    expect(refused({ redirect_uris: [REDIRECT], application_type: "service" })).toBe(
      "invalid_client_metadata",
    );
  });

  it("refuses redirect URIs this server would not use", () => {
    for (const uris of [
      [],
      ["myapp://callback"],
      ["http://app.example.com/cb"],
      ["https://u:p@app.example.com/cb"],
      ["https://app.example.com/cb#x"],
      Array.from({ length: 11 }, (_, i) => `https://app.example.com/cb${i}`),
    ]) {
      expect(refused({ redirect_uris: uris })).toBe("invalid_redirect_uri");
    }
    expect(refused({})).toBe("invalid_redirect_uri");
    expect(ok({ redirect_uris: ["http://127.0.0.1:8123/cb"] }).redirectUris).toEqual([
      "http://127.0.0.1:8123/cb",
    ]);
    expect(refused({ redirect_uris: [REDIRECT], post_logout_redirect_uris: ["myapp://bye"] })).toBe(
      "invalid_client_metadata",
    );
  });

  it("refuses a name with control characters or out of bounds, and a body that is not an object", () => {
    for (const name of ["", "   ", "a".repeat(101), "bad\\u202Ename", "line\\nbreak", 5]) {
      expect(
        refused({
          redirect_uris: [REDIRECT],
          client_name: typeof name === "string" ? JSON.parse(`"${name}"`) : name,
        }),
      ).toBe("invalid_client_metadata");
    }
    for (const body of [null, [], "x", 1]) expect(refused(body)).toBe("invalid_client_metadata");
  });
});

describe("readsAsInstance", () => {
  it("refuses a name containing a long instance name, but only the whole name for a short one", () => {
    expect(readsAsInstance("olliefms login", "olliefms")).toBe(true);
    expect(readsAsInstance("Sign in to 0LLIEFMS", "olliefms")).toBe(true);
    expect(readsAsInstance("Notes for App crews", "App")).toBe(false);
    expect(readsAsInstance("Old notes", "Ol")).toBe(false);
    expect(readsAsInstance("App", "app")).toBe(true);
    // Five characters is long enough for "contains".
    expect(readsAsInstance("Notes for Fleet crews", "Fleet")).toBe(true);
    expect(readsAsInstance("Notes", "O")).toBe(false);
    expect(readsAsInstance("Ol", "Ol")).toBe(true);
  });
});
