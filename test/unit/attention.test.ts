import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type AttentionKind, type Candidate, FIXES, type Fix } from "../../src/attention/kinds.js";
import { progress, workSince } from "../../src/attention/store.js";
import { DEFAULT_SCOPE_PREFIX, toWire } from "../../src/core/auth/prefix.js";
import type { SignedIn } from "../../src/core/auth/principal.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { FIX_NEEDS, mayHaveSection, presentAttention } from "../../src/policy/attention.js";
import type { TripStopRecord } from "../../src/trips/store.js";

const spec = JSON.parse(readFileSync(new URL("../../openapi.json", import.meta.url), "utf8")) as {
  paths: Record<string, Record<string, { operationId?: string; "x-required-scopes"?: string[] }>>;
};
const published = new Map(
  Object.values(spec.paths).flatMap((methods) =>
    Object.values(methods).map((o) => [o.operationId, o["x-required-scopes"]] as const),
  ),
);
const wire = (s: Scope) => toWire(s, DEFAULT_SCOPE_PREFIX);

const who = (...scopes: Scope[]) => ({ kind: "token", scopes, driverProfileId: "d1" }) as unknown as SignedIn;
const candidate = (kind: AttentionKind, fixes: Fix[], over: Partial<Candidate> = {}): Candidate => ({
  kind,
  key: `${kind}:x`,
  urgency: "now",
  dueAt: null,
  subject: { type: "trip", id: "x", label: "X" },
  related: [],
  facts: {},
  reads: ["trip"],
  fixes,
  ...over,
});

describe("the operations that put things right", () => {
  it.each(FIXES)("%s exists and asks the scopes the policy checks", (fix) => {
    const need = FIX_NEEDS[fix];
    // A driver may file papers against their own trips, but items on loads go
    // to the office only, so the policy leaves that form out.
    const own = need.own || fix === "documents.create";
    // The one who left a tip may reword it for a day: that reviews nothing.
    const other = fix === "facilityTips.update" ? [wire(SCOPE.stopsWriteSelf)] : [];
    const scopes = need.all.flatMap((s) => (own ? [wire(s), wire(`${s}:self` as Scope)] : [wire(s)]));
    expect([...(published.get(fix) ?? [])].sort()).toEqual([...scopes, ...other].sort());
  });
});

describe("who is told", () => {
  const trip = candidate("trip_late", ["trips.update", "trips.updateStop"], {
    owners: { driverProfileIds: ["d1"], truckId: null },
  });
  it("gives an item only with an operation the caller could call on it", () => {
    expect(presentAttention(who("trips:read"), trip)).toBeNull();
    expect(presentAttention(who("trips:write"), trip)).toBeNull();
    expect(presentAttention(who("trips:read", "trips:write"), trip)?.operations).toEqual(["trips.update"]);
    const driver = who("trips:read:self", "stops:write:self");
    expect(presentAttention(driver, trip)?.operations).toEqual(["trips.updateStop"]);
    expect(
      presentAttention(driver, { ...trip, owners: { driverProfileIds: ["d2"], truckId: null } }),
    ).toBeNull();
    // An item that says nothing of whose it is belongs to nobody.
    expect(presentAttention(driver, candidate("trip_late", ["trips.updateStop"]))).toBeNull();
  });
  it("tells who may not read hours of a trip nobody could make, and where trucks are only to who may know", () => {
    const certain = candidate("trip_late", ["trips.update"], {
      facts: { basis: "best_case" },
      reads: ["trip", "positions"],
    });
    const planned = candidate("trip_hours_short", ["trips.update"], {
      facts: { basis: "plan" },
      reads: ["trip", "hours"],
      otherwise: certain,
    });
    const basis = (...more: Scope[]) =>
      presentAttention(who("trips:read", "trips:write", ...more), planned)?.facts.basis;
    expect(basis("hos:read", "positions:read")).toBe("plan");
    expect(basis("positions:read")).toBe("best_case");
    expect(basis()).toBeUndefined();
  });
  it("keeps money from a caller who may not read rates", () => {
    const bill = candidate("invoice_overdue", ["invoices.send"], {
      reads: ["load"],
      facts: { balance: 5, amount: 9, amountPaid: 4, dueOn: "2026-01-01", promisedOn: null },
    });
    expect(presentAttention(who("loads:read", "loads:invoice"), bill)?.facts).toEqual({
      dueOn: "2026-01-01",
    });
    expect(presentAttention(who("loads:read", "loads:invoice", "rates:read"), bill)?.facts.balance).toBe(5);
  });
  it("keeps to itself when a truck last reported, and papers that show money", () => {
    const silent = candidate("trip_silent", ["checkCalls.create"], {
      dueAt: new Date(0),
      facts: { lastReportAt: "1970-01-01T00:00:00.000Z", minutesSilent: 9, stopName: "Dallas" },
    });
    const some = presentAttention(who("trips:read", "check-calls:write"), silent);
    expect(some).toMatchObject({ dueAt: null, facts: { stopName: "Dallas" } });
    expect(Object.keys(some?.facts ?? {})).toEqual(["stopName"]);
    const all = who("trips:read", "check-calls:write", "positions:read", "check-calls:read", "hos:read");
    expect(presentAttention(all, silent)).toMatchObject({ dueAt: "1970-01-01T00:00:00.000Z" });

    const papers = (...missingDocuments: string[]) =>
      candidate("load_papers_missing", ["documents.create"], {
        reads: ["load"],
        facts: { missingDocuments },
      });
    const clerk = who("loads:read", "blobs:write");
    expect(presentAttention(clerk, papers("rate_confirmation"))).toBeNull();
    expect(presentAttention(clerk, papers("pod", "rate_confirmation"))?.facts).toEqual({
      missingDocuments: ["pod"],
    });
  });
  it("offers a section only to who could act in it", () => {
    expect(mayHaveSection(who("trips:read"), "trips")).toBe(false);
    expect(mayHaveSection(who("trips:read:self", "stops:write:self"), "trips")).toBe(true);
    expect(mayHaveSection(who("loads:read:self", "blobs:write:self"), "loads")).toBe(false);
  });
});

describe("where a trip has got to", () => {
  const s = (id: string, arrived: boolean, left: boolean, skipped = false) =>
    ({
      id,
      actualArrival: arrived ? new Date() : null,
      actualDeparture: left ? new Date() : null,
      skippedAt: skipped ? new Date() : null,
    }) as TripStopRecord;
  it("stands at an arrival with no departure, and passes over stops with no times", () => {
    const at = progress([
      s("a", false, false),
      s("b", true, false),
      s("c", false, false, true),
      s("d", false, false),
    ]);
    expect(at.at?.id).toBe("b");
    expect(at.ahead.map((x) => x.id)).toEqual(["d"]);
    expect(progress([s("a", true, true), s("b", false, false)])).toMatchObject({
      at: null,
      ahead: [{ id: "b" }],
    });
  });
});

describe("since when a truck has had work", () => {
  const at = (h: number) => new Date(h * 3600_000);
  const s = (due: number | null, arrived: number | null = null, left: number | null = null) =>
    ({
      plannedStart: due === null ? null : at(due),
      plannedEnd: null,
      actualArrival: arrived === null ? null : at(arrived),
      actualDeparture: left === null ? null : at(left),
      skippedAt: null,
    }) as TripStopRecord;
  const since = (...stops: TripStopRecord[]) => workSince({ dispatchedAt: at(10), stops }, 4 * 3600_000);
  it("stays the same as the trip goes on", () => {
    for (const first of [s(72), s(72, 71), s(72, 71, 73)]) expect(since(first, s(100))).toEqual(at(68));
  });
  it("is an earlier arrival, never before the dispatch, and unknown with nothing to go by", () => {
    expect(since(s(72, 60), s(100))).toEqual(at(60));
    expect(since(s(12))).toEqual(at(10));
    expect(since(s(null, 30), s(null))).toEqual(at(30));
    expect(since(s(null))).toBeNull();
  });
});
