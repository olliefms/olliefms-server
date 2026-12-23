import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signingKeyAdvice } from "../../src/idp/keys.js";

const rsa = (modulusLength: number) =>
  JSON.stringify(generateKeyPairSync("rsa", { modulusLength }).publicKey.export({ format: "jwk" }));

describe("signingKeyAdvice", () => {
  it("says nothing about a key as long as new ones", () => {
    expect(signingKeyAdvice(rsa(3072))).toBeNull();
    expect(signingKeyAdvice(rsa(4096))).toBeNull();
  });
  it("says how to replace a shorter one, or a P-256 one", () => {
    expect(signingKeyAdvice(rsa(2048))).toMatch(/2048-bit RSA key.*3072.*idp key rotate/);
    const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "jwk" });
    expect(signingKeyAdvice(JSON.stringify(ec))).toMatch(/P-256.*IDP_SIGNING_ALG=RS256.*idp key rotate/);
  });
});
