import { describe, expect, it } from "vitest";
import { ALL_SCOPES, SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { inBrief, reachesFar, summarize } from "../../src/idp/consentSummary.js";
import { ROLES, roleScopes } from "../../src/idp/roles.js";

describe("the consent page's summary", () => {
  it("has words for every scope", () => {
    for (const scope of ALL_SCOPES) {
      const { far, change, remove, see } = summarize([scope]);
      expect(far.length + change.length + remove.length + see.length, scope).toBe(1);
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
        "expenses:delete",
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
      remove: [],
      see: ["your own trips", "your own pay"],
    });
  });

  it("names what can only be seen beside what can be managed", () => {
    const held: Scope[] = [SCOPE.expensesRead, SCOPE.expensesWrite, SCOPE.accountingRead, SCOPE.tripsRead];
    expect(summarize(held)).toEqual({
      far: ["Change expenses"],
      change: [],
      remove: [],
      see: ["trips", "the books (driver pay included)"],
    });
  });

  it("names one's own only where everyone's isn't", () => {
    const both = [SCOPE.tripsRead, SCOPE.tripsReadSelf, SCOPE.stopsWriteSelf];
    expect(summarize(both)).toMatchObject({ change: ["your own trips"], see: ["trips"] });
    expect(summarize([...both, SCOPE.tripsWrite])).toMatchObject({ change: ["trips"], see: [] });
    expect(summarize([SCOPE.expensesWrite, SCOPE.expensesWriteSelf]).change).toEqual([]);
  });

  it("names the parts of money while they are few", () => {
    expect(summarize([SCOPE.payWrite, SCOPE.ratesWrite]).far).toEqual([
      "Set driver pay",
      "Change load rates",
    ]);
    const most = [SCOPE.ratesWrite, SCOPE.loadsInvoice, SCOPE.expensesReview, SCOPE.accountingWrite];
    expect(summarize(most).far).toEqual(["Change money records"]);
    expect(summarize([SCOPE.companyImport]).far).toEqual(["Replace all records"]);
  });

  it("still says what can be seen beside a line about the same records", () => {
    expect(summarize([SCOPE.loadsRead, SCOPE.loadsInvoice])).toMatchObject({
      far: ["Change invoices"],
      see: ["loads"],
    });
    expect(summarize([SCOPE.accountingRead, SCOPE.accountingWrite]).see).toEqual([
      "the books (driver pay included)",
    ]);
  });

  it("deletes only what can be deleted", () => {
    expect(summarize([SCOPE.meWrite, SCOPE.tripsDelete, SCOPE.blobsDelete, SCOPE.expensesDelete])).toEqual({
      far: [],
      change: ["documents", "your own account"],
      remove: ["trips", "expenses nobody has reviewed"],
      see: [],
    });
  });

  it("reads, for each built-in role", () => {
    const said = Object.fromEntries(ROLES.map((role) => [role, summarize(roleScopes(role))]));
    expect(said).toMatchInlineSnapshot(`
      {
        "billing": {
          "change": [
            "customers",
            "fuel tax",
            "documents",
            "your own account",
          ],
          "far": [
            "Approve and pay drivers' statements",
            "Send your notifications elsewhere",
            "Change money records",
          ],
          "remove": [],
          "see": [
            "trips",
            "loads",
            "facilities",
            "money records",
            "the change history",
          ],
        },
        "dispatcher": {
          "change": [
            "trips",
            "loads",
            "customers",
            "facilities",
            "trucks, trailers",
            "drivers",
            "hours of service",
            "scale tickets",
            "maintenance",
            "documents",
            "your own account",
          ],
          "far": [
            "Send your notifications elsewhere",
            "Change load rates, invoices and expenses",
          ],
          "remove": [],
          "see": [
            "live locations",
            "permits, insurance, drivers' licenses",
            "truck tablets",
            "the change history",
          ],
        },
        "driver": {
          "change": [
            "your own trips",
            "your truck's location",
            "your truck",
            "your own hours of service",
            "your own scale tickets",
            "your truck's maintenance",
            "your own documents",
            "your own expenses",
            "your own account",
          ],
          "far": [
            "Send your notifications elsewhere",
          ],
          "remove": [],
          "see": [
            "the loads on your trips",
            "your own pay",
          ],
        },
        "fleet_manager": {
          "change": [
            "trips",
            "loads",
            "customers",
            "facilities",
            "trucks, trailers",
            "drivers",
            "hours of service",
            "scale tickets",
            "maintenance",
            "permits, insurance, drivers' licenses",
            "fuel tax",
            "documents",
            "your own account",
          ],
          "far": [
            "Manage people and their sign-ins",
            "Set driver pay and pay drivers",
            "Pair truck tablets, which stay paired",
            "Send your notifications elsewhere",
            "Change money records",
          ],
          "remove": [
            "trips",
            "loads",
            "facilities",
            "trucks, trailers",
            "drivers",
            "maintenance",
          ],
          "see": [
            "live locations",
            "the change history",
          ],
        },
        "owner": {
          "change": [
            "trips",
            "loads",
            "customers",
            "facilities",
            "trucks, trailers",
            "drivers",
            "hours of service",
            "scale tickets",
            "maintenance",
            "permits, insurance, drivers' licenses",
            "fuel tax",
            "documents",
            "your own account",
          ],
          "far": [
            "Run the company: settings, owners, connected programs",
            "Manage people and their sign-ins",
            "Download or replace all records",
            "Set driver pay and pay drivers",
            "Pair truck tablets, which stay paired",
            "Send your notifications elsewhere",
            "Change money records",
          ],
          "remove": [
            "trips",
            "loads",
            "facilities",
            "trucks, trailers",
            "drivers",
            "maintenance",
          ],
          "see": [
            "live locations",
            "the change history",
          ],
        },
        "safety": {
          "change": [
            "trucks, trailers",
            "drivers",
            "hours of service",
            "scale tickets",
            "maintenance",
            "permits, insurance, drivers' licenses",
            "fuel tax",
            "documents",
            "your own account",
          ],
          "far": [
            "Send your notifications elsewhere",
          ],
          "remove": [],
          "see": [
            "facilities",
            "truck tablets",
            "the change history",
          ],
        },
      }
    `);
  });

  it("says the everyday rest in a sentence, short for each built-in role", () => {
    const said = Object.fromEntries(ROLES.map((role) => [role, inBrief(summarize(roleScopes(role)))]));
    expect(said).toMatchInlineSnapshot(`
      {
        "billing": "change customers, fuel tax, documents and your own account; see records such as trips, loads and facilities",
        "dispatcher": "see and change other records, such as trips, loads and drivers",
        "driver": "see and change records, such as your own trips, your truck's location and your truck",
        "fleet_manager": "see and change other records, such as trips, loads and drivers, and delete some",
        "owner": "see and change other records, such as trips, loads and drivers, and delete some",
        "safety": "see and change other records, such as drivers, trucks, trailers and hours of service",
      }
    `);
    expect(inBrief(summarize([SCOPE.tripsDelete, SCOPE.loadsRead]))).toBe("delete trips; see loads");
    expect(inBrief(summarize([SCOPE.usersWrite]))).toBeNull();
  });

  it("speaks of all records only when their export or import is asked for", () => {
    const rest = roleScopes("owner").filter((scope) => !scope.startsWith("company:"));
    expect(summarize(rest).far.join()).not.toContain("all records");
  });
});
