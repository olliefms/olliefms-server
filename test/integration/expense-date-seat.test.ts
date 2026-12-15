import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expense, principal } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// A driver with expenses:write:self may name a truck or trailer only when they
// were seated in that truck, or it was pulling that trailer, around the spent
// day. Moving the spent day must not leave the earlier truck or trailer in
// place. These assertions fail while a date-only change skips that check.

const PLACEHOLDER = "placeholder-not-a-secret";
const DAY = 24 * 60 * 60 * 1000;

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Stored = typeof expense.$inferSelect;

let t: TestApp;
let owner: H;
let driverUser: H;
let driverId: string;
let truckId: string;
let otherTruckId: string;
let trailerId: string;
let seatDay: string;
let insideDay: string;
let outsideDay: string;

function send(h: H, method: string, path: string, body?: unknown) {
  return t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function ok(res: Response | Promise<Response>, status = 200): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as Rec;
}

function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

function shiftDay(day: string, days: number): string {
  const at = new Date(`${day}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

async function stored(id: string): Promise<Stored> {
  const [row] = await t.db.select().from(expense).where(eq(expense.id, id));
  if (!row) throw new Error(`expense ${id} is not stored`);
  return row;
}

// The spent day still names equipment the seat or hitch window does not cover.
function claimsOutside(row: Stored, equipment: { truckId?: string; trailerId?: string }): boolean {
  if (row.incurredOn !== outsideDay) return false;
  if (equipment.truckId !== undefined && row.truckId === equipment.truckId) return true;
  if (equipment.trailerId !== undefined && row.trailerId === equipment.trailerId) return true;
  return false;
}

async function totals(groupBy: "truck" | "trailer", day: string): Promise<Rec[]> {
  const body = await ok(send(owner, "GET", `/v1/expenses/totals?from=${day}&to=${day}&groupBy=${groupBy}`));
  return body.groups as Rec[];
}

// Create on the seated day, then change only the fields given (never the
// equipment ids). A reviewer then approves whatever is still submitted. The
// equipment must not be claimable on the outside day, in the row or in totals.
async function assertDateChangeDropsOutsideEquipment(
  links: { truckId?: string; trailerId?: string },
  patch: Record<string, unknown>,
  amount: number,
  beforePatch?: (id: string) => Promise<void>,
) {
  const created = await ok(
    send(driverUser, "POST", "/v1/expenses", {
      category: "parking",
      amount,
      paidBy: "driver",
      incurredOn: seatDay,
      ...links,
    }),
    201,
  );
  const id = created.id;
  if (beforePatch) await beforePatch(id);
  const res = await send(driverUser, "PATCH", `/v1/expenses/${id}`, patch);
  const afterPatch = await stored(id);
  const claimed = claimsOutside(afterPatch, links);
  if (afterPatch.status === "submitted") {
    const reviewed = await send(owner, "POST", `/v1/expenses/${id}/review`, {
      decision: "approve",
      waiveDocuments: { reason: "Card statement" },
    });
    expect(reviewed.status, await reviewed.clone().text()).toBe(200);
  }
  const afterReview = await stored(id);
  const approvedOutside = afterReview.status === "approved" && claimsOutside(afterReview, links);
  const grouped: string[] = [];
  if (links.truckId) {
    const hit = (await totals("truck", outsideDay)).find((g) => g.key === links.truckId);
    if (hit && Number(hit.reimbursements) > 0) grouped.push("truck");
  }
  if (links.trailerId) {
    const hit = (await totals("trailer", outsideDay)).find((g) => g.key === links.trailerId);
    if (hit && Number(hit.reimbursements) > 0) grouped.push("trailer");
  }
  expect({
    patchStatus: res.status,
    claimed,
    approvedOutside,
    grouped,
    incurredOn: afterReview.incurredOn,
    truckId: afterReview.truckId,
    trailerId: afterReview.trailerId,
    status: afterReview.status,
  }).toMatchObject({ claimed: false, approvedOutside: false, grouped: [] });
}

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "seat-owner", password: PLACEHOLDER, roles: ["owner"] });
  await createUser(t, { username: "seat-driver", password: PLACEHOLDER, roles: ["driver"] });
  owner = (await accessTokenFor(t, "seat-owner")).headers;
  // The fleet's day is UTC, the same clock the seat window uses.
  await ok(send(owner, "POST", "/v1/terminals", { name: "UTC yard", timezone: "UTC", isDefault: true }), 201);
  const yard = await ok(
    send(owner, "POST", "/v1/facilities", {
      name: "UTC drop yard",
      address: { line1: "1 Main St", city: "Memphis", state: "TN" },
      lat: 35.1,
      lng: -90,
      timezone: "UTC",
    }),
    201,
  );
  const [who] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, "seat-driver"));
  if (!who) throw new Error("driver principal missing");
  driverId = (await ok(send(owner, "POST", "/v1/drivers", { name: "Seat Driver", principalId: who.id }), 201))
    .id;
  driverUser = (await accessTokenFor(t, "seat-driver")).headers;
  truckId = (await ok(send(owner, "POST", "/v1/trucks", { unitNumber: "SEAT-1" }), 201)).id;
  otherTruckId = (await ok(send(owner, "POST", "/v1/trucks", { unitNumber: "SEAT-2" }), 201)).id;
  trailerId = (await ok(send(owner, "POST", "/v1/trailers", { unitNumber: "SEAT-T1", type: "dry_van" }), 201))
    .id;

  const now = new Date();
  const seatedAt = new Date(now.getTime() - 6 * DAY);
  const leftAt = new Date(seatedAt.getTime() + 12 * 60 * 60 * 1000);
  seatDay = utcDay(seatedAt);
  insideDay = shiftDay(seatDay, -1);
  outsideDay = utcDay(now);
  await ok(
    send(owner, "PUT", `/v1/trucks/${truckId}/roster`, {
      driverIds: [driverId],
      effectiveAt: seatedAt.toISOString(),
    }),
  );
  await ok(
    send(owner, "PUT", `/v1/trucks/${truckId}/trailers`, {
      trailerIds: [trailerId],
      effectiveAt: seatedAt.toISOString(),
    }),
  );
  await ok(
    send(owner, "PUT", `/v1/trucks/${truckId}/roster`, {
      driverIds: [],
      effectiveAt: leftAt.toISOString(),
    }),
  );
  await ok(
    send(owner, "PUT", `/v1/trucks/${truckId}/trailers`, {
      trailerIds: [],
      effectiveAt: leftAt.toISOString(),
      dropFacilityId: yard.id,
    }),
  );
});

afterAll(async () => {
  await t?.stop();
});

describe("driver expense spent-day and equipment", () => {
  it("refuses the outside day at create, and when the truck is named in the update", async () => {
    const created = await ok(
      send(driverUser, "POST", "/v1/expenses", {
        category: "parking",
        amount: 11.11,
        paidBy: "driver",
        incurredOn: seatDay,
        truckId,
      }),
      201,
    );
    expect(created).toMatchObject({ truckId, incurredOn: seatDay, driverId });
    const deniedTruck = await send(driverUser, "POST", "/v1/expenses", {
      category: "parking",
      amount: 11.12,
      paidBy: "driver",
      incurredOn: outsideDay,
      truckId,
    });
    expect(deniedTruck.status).toBeGreaterThanOrEqual(400);
    const deniedTrailer = await send(driverUser, "POST", "/v1/expenses", {
      category: "parking",
      amount: 11.13,
      paidBy: "driver",
      incurredOn: outsideDay,
      trailerId,
    });
    expect(deniedTrailer.status).toBeGreaterThanOrEqual(400);

    // A different truck is in the change, so the seat check runs and the row stays.
    const before = await stored(created.id);
    const named = await send(driverUser, "PATCH", `/v1/expenses/${created.id}`, {
      incurredOn: seatDay,
      truckId: otherTruckId,
    });
    expect(named.status).toBeGreaterThanOrEqual(400);
    const after = await stored(created.id);
    expect(after.incurredOn).toBe(before.incurredOn);
    expect(after.truckId).toBe(before.truckId);
    expect(after.truckId).not.toBe(otherTruckId);
  });

  it("does not keep the same truck when the spent day changes and the body repeats that truck", async () => {
    await assertDateChangeDropsOutsideEquipment({ truckId }, { incurredOn: outsideDay, truckId }, 17.17);
  });

  it("keeps the truck when the new spent day is still inside the seat window", async () => {
    const created = await ok(
      send(driverUser, "POST", "/v1/expenses", {
        category: "parking",
        amount: 12.12,
        paidBy: "driver",
        incurredOn: seatDay,
        truckId,
        trailerId,
      }),
      201,
    );
    const moved = await ok(
      send(driverUser, "PATCH", `/v1/expenses/${created.id}`, { incurredOn: insideDay }),
    );
    expect(moved).toMatchObject({ incurredOn: insideDay, truckId, trailerId, status: "submitted" });
    const row = await stored(created.id);
    expect(row.incurredOn).toBe(insideDay);
    expect(row.truckId).toBe(truckId);
    expect(row.trailerId).toBe(trailerId);
  });

  it("does not keep a truck and trailer when only the spent day changes", async () => {
    await assertDateChangeDropsOutsideEquipment({ truckId, trailerId }, { incurredOn: outsideDay }, 18.41);
  });

  it("does not keep the truck when the spent day changes with an unrelated field", async () => {
    await assertDateChangeDropsOutsideEquipment(
      { truckId },
      { incurredOn: outsideDay, vendor: "Pilot" },
      19.42,
    );
  });

  it("does not keep a trailer that was not in the patch when the spent day changes", async () => {
    await assertDateChangeDropsOutsideEquipment({ trailerId }, { incurredOn: outsideDay }, 20.43);
  });

  it("does not keep the truck when a rejected expense is resubmitted on an outside day", async () => {
    await assertDateChangeDropsOutsideEquipment(
      { truckId },
      { incurredOn: outsideDay },
      21.44,
      async (id) => {
        const rejected = await send(owner, "POST", `/v1/expenses/${id}/review`, {
          decision: "reject",
          note: "Wrong day",
        });
        expect(rejected.status, await rejected.clone().text()).toBe(200);
        expect((await stored(id)).status).toBe("rejected");
      },
    );
  });
});
