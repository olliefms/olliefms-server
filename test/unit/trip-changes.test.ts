import { describe, expect, it } from "vitest";
import type { PlanStop, TripPlan } from "../../src/db/schema/index.js";
import { wordingOf } from "../../src/notifications/wording.js";
import { changesBetween, newsFor } from "../../src/trips/planChanges.js";

// How two versions of what a trip's crew was told differ, and how the
// notification says it (docs/design/trip-changes.md).

const stop = (id: string, over: Partial<PlanStop> = {}): PlanStop => ({
  id,
  type: "pickup",
  name: `Stop ${id}`,
  facility: {
    id: `f-${id}`,
    name: `Stop ${id}`,
    address: "1 Main St",
    city: "Memphis",
    state: "TN",
    postalCode: "38101",
  },
  zone: "America/Chicago",
  start: "2026-01-07T14:00:00.000Z",
  end: null,
  appointmentKind: "appointment",
  serviceType: null,
  reference: null,
  hazmat: false,
  instructions: "",
  ...over,
});
const plan = (over: Partial<TripPlan> = {}): TripPlan => ({
  state: "under_way",
  truck: { id: "t1", unitNumber: "101" },
  trailers: [],
  drivers: [{ id: "d1", name: "Dan" }],
  notes: "",
  stops: [stop("a"), stop("b"), stop("c")],
  ...over,
});
const none = new Set<string>();
const kinds = (a: TripPlan, b: TripPlan, behind = none) => changesBetween(a, b, behind).map((c) => c.what);

describe("what changed", () => {
  it("says nothing of two versions that are the same to the crew", () => {
    expect(changesBetween(plan(), plan(), none)).toEqual([]);
    const team = (ids: string[]) => plan({ drivers: ids.map((id) => ({ id, name: id })) });
    expect(kinds(team(["d1", "d2"]), team(["d2", "d1"]))).toEqual([]);
  });

  it("gives an appointment's old and new times, local to the stop", () => {
    const b = plan({ stops: [stop("a", { start: "2026-01-07T16:30:00.000Z" }), stop("b"), stop("c")] });
    expect(changesBetween(plan(), b, none)).toEqual([
      {
        what: "appointment",
        stopId: "a",
        stopName: "Stop a",
        stopType: "pickup",
        was: {
          text: null,
          start: "2026-01-07T08:00:00-06:00",
          end: null,
          timezone: "America/Chicago",
          appointmentKind: "appointment",
        },
        now: {
          text: null,
          start: "2026-01-07T10:30:00-06:00",
          end: null,
          timezone: "America/Chicago",
          appointmentKind: "appointment",
        },
      },
    ]);
  });

  it("tells a stop added or removed from a new order of the same stops", () => {
    expect(kinds(plan(), plan({ stops: [stop("a"), stop("x"), stop("b"), stop("c")] }))).toEqual([
      "stop_added",
    ]);
    expect(kinds(plan(), plan({ stops: [stop("a"), stop("c")] }))).toEqual(["stop_removed"]);
    const [moved] = changesBetween(plan(), plan({ stops: [stop("b"), stop("a"), stop("c")] }), none);
    expect(moved).toMatchObject({
      what: "stop_order",
      was: { text: "Stop a\nStop b\nStop c" },
      now: { text: "Stop b\nStop a\nStop c" },
    });
  });

  it("names the zone on each side, and the type of a removed stop", () => {
    const moved = plan({ stops: [stop("a", { zone: "America/Phoenix" }), stop("b")] });
    expect(changesBetween(plan(), moved, none)).toMatchObject([
      {
        what: "appointment",
        was: { start: "2026-01-07T08:00:00-06:00", timezone: "America/Chicago" },
        now: { start: "2026-01-07T07:00:00-07:00", timezone: "America/Phoenix" },
      },
      { what: "stop_removed", stopType: "pickup", was: { timezone: "America/Chicago" }, now: null },
    ]);
    expect(changesBetween(plan(), plan({ notes: "x" }), none)).toMatchObject([
      { stopType: null, now: { timezone: null } },
    ]);
  });

  it("is silent about a stop left already", () => {
    const b = plan({ stops: [stop("a", { reference: "PU 9" }), stop("b"), stop("c")] });
    expect(kinds(plan(), b)).toEqual(["reference"]);
    expect(kinds(plan(), b, new Set(["a"]))).toEqual([]);
  });

  it("says a new place once, not also its name and address", () => {
    const there = { id: "f-z", name: "Z", address: "9 Elm", city: "Tulsa", state: "OK", postalCode: null };
    const b = plan({ stops: [stop("a", { name: "Z", facility: there }), stop("b"), stop("c")] });
    expect(kinds(plan(), b)).toEqual(["facility"]);
  });

  it("tells of a corrected ZIP code", () => {
    const a = stop("a");
    const b = plan({
      stops: [{ ...a, facility: { ...a.facility, postalCode: "38118" } }, stop("b"), stop("c")],
    });
    expect(changesBetween(plan(), b, none)).toMatchObject([
      { what: "address", now: { text: "1 Main St, Memphis, TN 38118" } },
    ]);
  });

  it("names the truck, trailers, drivers, notes and what a stop asks for", () => {
    const b = plan({
      truck: { id: "t2", unitNumber: "102" },
      trailers: [{ id: "r1", unitNumber: "53A" }],
      drivers: [
        { id: "d1", name: "Dan" },
        { id: "d2", name: "Eve" },
      ],
      notes: "Call ahead",
      stops: [
        stop("a", { type: "delivery", serviceType: "live_load", hazmat: true, instructions: "Door 4" }),
        stop("b"),
        stop("c"),
      ],
    });
    expect(kinds(plan(), b)).toEqual([
      "truck",
      "trailers",
      "drivers",
      "trip_notes",
      "stop_type",
      "service_type",
      "hazmat",
      "instructions",
    ]);
  });
});

describe("what waits for a driver", () => {
  it("is nothing once a change is taken back", () => {
    expect(newsFor("d1", plan(), plan(), none)).toBeNull();
    expect(newsFor("d1", plan(), plan({ notes: "New" }), none)?.what).toBe("changed");
  });
  it("is the end of the trip, or of their part in it, and no more", () => {
    expect(newsFor("d1", plan(), plan({ state: "cancelled", notes: "x" }), none)).toEqual({
      what: "cancelled",
      changes: [],
    });
    const other = plan({ drivers: [{ id: "d2", name: "Eve" }], notes: "x" });
    expect(newsFor("d1", plan(), other, none)).toEqual({ what: "reassigned", changes: [] });
    // One who never had it.
    expect(newsFor("d3", plan(), other, none)).toBeNull();
  });
});

describe("the notification's words", () => {
  const body = (payload: Record<string, unknown>) =>
    wordingOf({
      type: "trip.changed",
      entityKind: "trip",
      entityId: "x",
      payload: { tripId: "x", tripNumber: "T-1", ...payload },
    }).body;
  const at = (start: string, end: string | null = null) => ({ text: null, start, end });

  it("says the change, and how many more there are", () => {
    const appointment = {
      what: "appointment",
      stopName: "Tolliver Foods",
      was: at("2026-01-07T07:00:00-06:00"),
      now: at("2026-01-07T08:00:00-06:00", "2026-01-07T10:00:00-06:00"),
    };
    expect(body({ change: "stops", changes: [appointment], changeCount: 1 })).toBe(
      "Tolliver Foods: now Wed, Jan 7, 8:00 AM to 10:00 AM",
    );
    const added = { what: "stop_added", stopName: "Yard", was: null, now: at("2026-01-08T09:00:00-06:00") };
    const notes = { what: "trip_notes", stopName: null, was: null, now: null };
    expect(body({ change: "stops", changes: [added, notes, notes, notes], changeCount: 12 })).toBe(
      "Added: Yard, Thu, Jan 8, 9:00 AM. New trip notes. New trip notes. And 9 more",
    );
  });
  it("still words a row written before it said what changed", () => {
    expect(body({ change: "stops" })).toBe("Its stops changed; check the trip");
    expect(body({ change: "reassigned" })).toBe("The trip is no longer yours");
  });
});
