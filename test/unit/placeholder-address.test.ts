import { describe, expect, it } from "vitest";
import { hidePlaceholderAddresses, isRealEmail, isReservedEmail } from "../../src/core/auth/email.js";

// "Never shown, never linked" holds for any address in the reserved .invalid
// domain, whichever placeholder form the built-in accounts use: the plan's
// <user id>@invalid and the <username>@local.invalid they keep (the spike in
// test/idp/placeholder-address.test.ts).
const ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const FORMS = [`${ID}@invalid`, `${ID}@local.invalid`, "spike.local@local.invalid", "x@a.b.INVALID."];

describe("placeholder addresses", () => {
  it.each(FORMS)("%s is reserved, not real, and hidden in output", (address) => {
    expect(isReservedEmail(address)).toBe(true);
    expect(isRealEmail(address)).toBe(false);
    expect(hidePlaceholderAddresses(`email ${address} here`)).toBe("email (hidden) here");
  });

  it("leaves a real address alone", () => {
    expect(isReservedEmail("ops@invalid.example.com")).toBe(false);
    expect(isRealEmail("ops@invalid.example.com")).toBe(true);
  });
});
