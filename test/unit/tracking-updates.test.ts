import { expect, describe as group, it } from "vitest";
import { describe } from "../../src/tracking/emailUpdates.js";
import { changesBetween, ETA_EVERY_MS } from "../../src/tracking/updates.js";
import type { TrackingStop, TrackingView } from "../../src/tracking/view.js";

// What counts as a pushed tracking update (decisions B12, B13) and how an
// email says it (B14).

const now = new Date("2026-12-01T12:00:00Z");
const stop = (position: number, over: Partial<TrackingStop> = {}): TrackingStop => ({
  position,
  type: position === 1 ? "pickup" : "delivery",
  name: position === 1 ? "Memphis DC" : "Nashville DC",
  city: position === 1 ? "Memphis" : "Nashville",
  state: "TN",
  timezone: "America/Chicago",
  appointment: { kind: "appointment", start: null, end: null },
  eta: null,
  arrivedAt: null,
  departedAt: null,
  ...over,
});
const view = (status: TrackingView["status"], stops: TrackingStop[]): TrackingView => ({
  version: "tracking.v1",
  state: "active",
  carrier: { name: "Carrier", logoUrl: null },
  load: { number: "L1", customerRef: null },
  status,
  stops,
  position: null,
  generatedAt: now.toISOString(),
});
const types = (r: ReturnType<typeof changesBetween>) => r.updates.map((u) => u.type);

group("tracking changes", () => {
  it("reports dispatch, each arrival and departure, and delivery once", () => {
    const booked = changesBetween(null, view("booked", [stop(1), stop(2)]), now);
    expect(types(booked)).toEqual([]);
    const out = changesBetween(
      booked.next,
      view("in_transit", [
        stop(1, { arrivedAt: "2026-12-01T08:00:00Z", departedAt: "2026-12-01T09:00:00Z" }),
        stop(2),
      ]),
      now,
    );
    expect(types(out)).toEqual(["dispatched", "arrived", "departed"]);
    expect(out.updates[1]?.occurredAt.toISOString()).toBe("2026-12-01T08:00:00.000Z");
    expect(out.updates[1]?.detail.stop).toMatchObject({ position: 1, city: "Memphis", state: "TN" });
    // Nothing new: nothing reported.
    const same = changesBetween(
      out.next,
      view("in_transit", [
        stop(1, { arrivedAt: "2026-12-01T08:00:00Z", departedAt: "2026-12-01T09:00:00Z" }),
        stop(2),
      ]),
      now,
    );
    expect(types(same)).toEqual([]);
    const done = changesBetween(
      same.next,
      view("delivered", [
        stop(1, { arrivedAt: "2026-12-01T08:00:00Z", departedAt: "2026-12-01T09:00:00Z" }),
        stop(2, { arrivedAt: "2026-12-01T11:00:00Z", departedAt: "2026-12-01T11:30:00Z" }),
      ]),
      now,
    );
    expect(types(done)).toEqual(["arrived", "departed", "delivered"]);
  });

  it("reports a cancellation, and no dispatch with it", () => {
    const r = changesBetween(null, view("cancelled", [stop(1), stop(2)]), now);
    expect(types(r)).toEqual(["cancelled"]);
    expect(types(changesBetween(r.next, view("cancelled", [stop(1), stop(2)]), now))).toEqual([]);
  });

  it("reports an ETA that moved 30 minutes or more, at most every 30 minutes a stop", () => {
    const first = changesBetween(null, view("in_transit", [stop(1, { eta: "2026-12-01T15:00:00Z" })]), now);
    expect(types(first)).toEqual(["dispatched", "eta_changed"]);
    expect(first.updates[1]?.detail.eta).toBe("2026-12-01T15:00:00Z");
    // 20 minutes later: too small a move.
    const small = changesBetween(
      first.next,
      view("in_transit", [stop(1, { eta: "2026-12-01T15:20:00Z" })]),
      now,
    );
    expect(types(small)).toEqual([]);
    // A big move, but too soon after the last one.
    const soon = new Date(now.getTime() + ETA_EVERY_MS - 1);
    const early = changesBetween(
      small.next,
      view("in_transit", [stop(1, { eta: "2026-12-01T16:00:00Z" })]),
      soon,
    );
    expect(types(early)).toEqual([]);
    const later = new Date(now.getTime() + ETA_EVERY_MS);
    const moved = changesBetween(
      early.next,
      view("in_transit", [stop(1, { eta: "2026-12-01T16:00:00Z" })]),
      later,
    );
    expect(types(moved)).toEqual(["eta_changed"]);
    // Arrived: ETAs stop.
    const there = changesBetween(
      moved.next,
      view("in_transit", [stop(1, { eta: "2026-12-01T18:00:00Z", arrivedAt: "2026-12-01T13:00:00Z" })]),
      new Date(later.getTime() + ETA_EVERY_MS),
    );
    expect(types(there)).toEqual(["arrived"]);
  });
});

group("tracking update words", () => {
  const s = {
    position: 2,
    type: "delivery",
    name: "Nashville DC",
    city: "Nashville",
    state: "TN",
    timezone: "America/Chicago",
  };
  it("says where and when, in the stop's time zone", () => {
    const d = describe("arrived", { stop: s, at: "2026-12-01T17:05:00Z" });
    expect(d.short).toBe("arrived at Nashville, TN");
    expect(d.line).toBe("Arrived at Nashville DC in Nashville, TN, Dec 1, 11:05 AM CST.");
    expect(describe("eta_changed", { stop: s, eta: "2026-12-01T20:00:00Z" }).line).toContain("2:00 PM CST");
  });
  it("words a check call with its delay reason", () => {
    expect(
      describe("check_call", { checkCall: { status: "delayed", delayReason: "traffic_jam" } }).line,
    ).toBe("The driver reported the load delayed (traffic jam).");
    expect(describe("check_call", { checkCall: { status: "odd", delayReason: null } }).short).toBe(
      "checking in",
    );
  });
});
