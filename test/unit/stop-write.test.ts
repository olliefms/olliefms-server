import { describe, expect, it } from "vitest";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { checkStopWrite, type StopWriteRequest } from "../../src/policy/stopWrite.js";
import { ALLOW, isDeny } from "../../src/policy/types.js";

const SELF: Scope[] = [SCOPE.stopsWriteSelf];
const PLAIN: Scope[] = [SCOPE.stopsWrite];
const DRIVER_FIELDS = ["eta", "actualArrival", "actualDeparture"];
const OTHER_FIELDS = ["plannedArrival", "label", "order", "lateness", "detention", "__proto__", "ETA", ""];

const refused = (held: Scope[], request: StopWriteRequest) => {
  const verdict = checkStopWrite(held, request);
  expect(isDeny(verdict), JSON.stringify(request)).toBe(true);
  expect(verdict).toMatchObject({ deny: expect.stringContaining(SCOPE.stopsWrite) });
  expect(verdict).toMatchObject({ requiredScope: SCOPE.stopsWrite });
};

describe("stop writes under stops:write:self", () => {
  it("accepts each driver field alone and in combination", () => {
    const combinations = [
      ...DRIVER_FIELDS.map((f) => [f]),
      ["eta", "actualArrival"],
      ["eta", "actualDeparture"],
      ["actualArrival", "actualDeparture"],
      DRIVER_FIELDS,
      [],
    ];
    for (const names of combinations) {
      expect(checkStopWrite(SELF, { op: "update", fields: names }), names.join()).toEqual(ALLOW);
    }
  });

  it("refuses the whole request for any other field, alone or beside an allowed one", () => {
    for (const field of OTHER_FIELDS) {
      refused(SELF, { op: "update", fields: [field] });
      refused(SELF, { op: "update", fields: [...DRIVER_FIELDS, field] });
    }
  });

  it("refuses adding or removing a stop, and an operation it does not know", () => {
    refused(SELF, { op: "add" });
    refused(SELF, { op: "remove" });
    refused(SELF, { op: "reorder", fields: [] } as unknown as StopWriteRequest);
  });
});

describe("stop writes under stops:write", () => {
  it("allows everything, with or without the :self form", () => {
    for (const held of [PLAIN, [...PLAIN, ...SELF]]) {
      expect(checkStopWrite(held, { op: "add" })).toEqual(ALLOW);
      expect(checkStopWrite(held, { op: "remove" })).toEqual(ALLOW);
      expect(checkStopWrite(held, { op: "update", fields: OTHER_FIELDS })).toEqual(ALLOW);
    }
  });
});

describe("stop writes with neither scope", () => {
  it("refuses everything", () => {
    for (const held of [[], [SCOPE.stopsRead, SCOPE.stopsReadSelf, SCOPE.tripsWrite]]) {
      refused(held, { op: "add" });
      refused(held, { op: "remove" });
      refused(held, { op: "update", fields: [] });
      refused(held, { op: "update", fields: ["eta"] });
    }
  });
});
