import { expect, it } from "vitest";
import { BUILTIN_ISSUER } from "../../src/core/auth/directory.js";
import { issuedBefore } from "../../src/core/auth/signedOut.js";

const out = new Date("2026-12-22T12:00:00.500Z");
const at = (s: string) => new Date(`2026-12-22T${s}Z`);

it("takes only a token from after the sign-out", () => {
  const builtin = (s: string) => issuedBefore({ issuer: BUILTIN_ISSUER, issuedAt: at(s) }, out);
  expect(builtin("11:59:59")).toBe(true);
  expect(builtin("12:00:00")).toBe(true);
  expect(builtin("12:00:01")).toBe(false);
});

it("allows for an external issuer's clock, and refuses one with no iat for a day", () => {
  const issuer = "https://idp.example.com";
  expect(issuedBefore({ issuer, issuedAt: at("12:00:45") }, out)).toBe(true);
  expect(issuedBefore({ issuer, issuedAt: at("12:01:01") }, out)).toBe(false);
  expect(issuedBefore({ issuer }, out, new Date(out.getTime() + 3600_000))).toBe(true);
  expect(issuedBefore({ issuer }, out, new Date(out.getTime() + 25 * 3600_000))).toBe(false);
});
