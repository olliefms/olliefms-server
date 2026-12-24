import { describe, expect, it } from "vitest";
import { ALL_SCOPES, SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { reachesFar, summarize } from "../../src/idp/consentSummary.js";

describe("the consent page's summary", () => {
  it("has words for every scope", () => {
    for (const scope of ALL_SCOPES) {
      const { far, change, see } = summarize([scope]);
      expect(far.length + change.length + see.length, scope).toBe(1);
      // A module's words are only for what this doesn't know.
      expect([...change, ...see].join(), scope).not.toContain("features added");
    }
    expect(summarize(["fuel.cards:write"]).change).toEqual(["features added to this server"]);
    expect(summarize(["fuel.cards:read:self"]).see).toEqual(["your part of features added to this server"]);
  });

  // A new scope that changes something is one of these two: decide which.
  it("gives a line of its own to what could do lasting harm", () => {
    const everyday = ALL_SCOPES.filter((scope) => !/:read(:self)?$/.test(scope) && !reachesFar(scope));
    expect(everyday.filter((scope) => !scope.endsWith(":self"))).toMatchInlineSnapshot(`
      [
        "me:write",
        "notifications:write",
        "devices:write",
        "webhooks:write",
        "loads:write",
        "loads:delete",
        "loads:cancel",
        "customers:write",
        "trips:write",
        "trips:delete",
        "stops:write",
        "check-calls:write",
        "drivers:write",
        "drivers:delete",
        "assets:write",
        "assets:delete",
        "positions:write",
        "facilities:write",
        "facilities:delete",
        "terminals:write",
        "blobs:write",
        "blobs:delete",
        "maintenance:write",
        "maintenance:delete",
        "compliance:write",
        "ifta:write",
        "hos:write",
        "scale-tickets:write",
      ]
    `);
  });

  it("never says a person's own records are everyone's", () => {
    const own = summarize([SCOPE.tripsReadSelf, SCOPE.blobsWriteSelf, SCOPE.driverSettlementsReadSelf]);
    expect(own).toEqual({
      far: [],
      change: ["your own documents"],
      deletes: false,
      see: ["your own trips", "your own pay"],
    });
  });

  it("names what can only be seen beside what can be managed", () => {
    const held: Scope[] = [SCOPE.expensesRead, SCOPE.expensesWrite, SCOPE.accountingRead, SCOPE.tripsRead];
    expect(summarize(held)).toEqual({
      far: ["Change expenses"],
      change: [],
      deletes: false,
      see: ["trips", "money records"],
    });
  });

  it("names one's own only where everyone's isn't", () => {
    const both = [SCOPE.tripsRead, SCOPE.tripsReadSelf, SCOPE.stopsWriteSelf];
    expect(summarize(both)).toMatchObject({ change: ["your own trips"], see: ["trips"] });
    expect(summarize([...both, SCOPE.tripsWrite])).toMatchObject({ change: ["trips"], see: [] });
    expect(summarize([SCOPE.expensesWrite, SCOPE.expensesWriteSelf]).change).toEqual([]);
  });

  it("names the parts of money while they are few", () => {
    expect(summarize([SCOPE.payWrite, SCOPE.ratesWrite]).far).toEqual(["Change load rates and driver pay"]);
    const most = [SCOPE.ratesWrite, SCOPE.loadsInvoice, SCOPE.expensesReview, SCOPE.accountingWrite];
    expect(summarize(most).far).toEqual(["Change money records"]);
    expect(summarize([SCOPE.companyImport]).far).toEqual(["Replace all records"]);
  });
});
