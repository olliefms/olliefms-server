import { describe, expect, it } from "vitest";
import { newClientId } from "../../src/idp/secrets.js";

describe("newClientId", () => {
  // The CLI reads an argument starting with "-" as an option, so such an id
  // could not be named to `idp client remove|disable|enable|rotate-secret`.
  it("never starts with a dash, so the CLI can name every client", () => {
    for (let i = 0; i < 5000; i++) expect(newClientId().startsWith("-")).toBe(false);
  });
});
