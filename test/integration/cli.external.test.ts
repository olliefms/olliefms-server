import { describe, expect, it } from "vitest";
import { cli } from "../helpers/cli.js";

// Refused before any database work, so no database is needed.
const nowhere = { url: "postgres://u:p@127.0.0.1:9/none" };
const ISSUER = "https://id.example.com";
const env = { OIDC_ISSUER: ISSUER };

describe("the CLI in external mode", () => {
  it.each([
    ["create-owner", "--username", "o"],
    ["user", "list"],
    ["user", "add", "--username", "u", "--role", "dispatcher"],
    ["user", "disable", "someone"],
    ["user", "role", "set", "someone", "--role", "owner"],
  ])("refuses %s with exit 4 managed_by_idp", async (...argv) => {
    const res = await cli(nowhere, argv, { env });
    expect(res.code).toBe(4);
    expect(res.stderr).toContain(`managed_by_idp: this instance trusts ${ISSUER}; manage accounts there`);
  });

  it("says so in JSON", async () => {
    const res = await cli(nowhere, ["user", "list", "--json"], { env });
    expect(res.code).toBe(4);
    expect(res.json()).toEqual({
      ok: false,
      error: {
        code: "refused",
        reason: "managed_by_idp",
        message: `managed_by_idp: this instance trusts ${ISSUER}; manage accounts there`,
      },
    });
  });

  it("shows the account commands as unavailable in help", async () => {
    const res = await cli(nowhere, ["--help"], { env });
    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/create-owner[^\n]*\n[^\n]*unavailable: OIDC_ISSUER is set/);
    const builtin = await cli(nowhere, ["--help"]);
    expect(builtin.stdout).not.toContain("unavailable");
  });

  it("still reports a bad configuration first", async () => {
    const res = await cli(nowhere, ["user", "list"], { env: { OIDC_ISSUER: "http://id.example.com" } });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("OIDC_ISSUER");
  });
});
