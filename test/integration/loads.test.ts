import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { events } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type StopRec = { id: string; position: number; [k: string]: unknown };

let t: TestApp;
let owner: H;
let dispatcher: H;
let driverUser: H;
let customerId: string;
let fortWorth: string; // America/Chicago
let fairburn: string; // America/New_York
let noZone: string; // no time zone yet

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "ld-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "ld-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "ld-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "ld-owner")).headers;
  dispatcher = (await accessTokenFor(t, "ld-dispatcher")).headers;
  driverUser = (await accessTokenFor(t, "ld-driver")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Landstar Dedicated" }), 201)).id;
  const place = (name: string, city: string, state: string, timezone?: string) =>
    ok(
      send(owner, "POST", "/v1/facilities", {
        name,
        address: { line1: "1 Main St", city, state },
        lat: 33,
        lng: -90,
        ...(timezone ? { timezone } : {}),
      }),
      201,
    );
  fortWorth = (await place("Google Fort Worth", "Fort Worth", "TX", "America/Chicago")).id;
  fairburn = (await place("Nefab", "Fairburn", "GA", "America/New_York")).id;
  noZone = (
    await ok(
      send(owner, "POST", "/v1/facilities", {
        name: "Somewhere new",
        address: { line1: "2 Main St", city: "Nowhere", state: "KS" },
      }),
      201,
    )
  ).id;
});
afterAll(async () => {
  await t?.stop();
});

function send(h: H, method: string, path: string, body?: unknown, extra: H = {}) {
  return t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function ok(res: Response | Promise<Response>, status = 200): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as Rec;
}

async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

const twoStops = () => [
  {
    type: "pickup",
    serviceType: "pre_loaded",
    facilityId: fortWorth,
    appointmentStart: "2026-12-04T15:00",
    notes: "Report the trailer number.",
  },
  {
    type: "delivery",
    serviceType: "drop_and_hook",
    facilityId: fairburn,
    appointmentStart: "2026-12-05T09:00",
    appointmentEnd: "2026-12-05T11:00",
  },
];

const newLoad = (extra: Record<string, unknown> = {}, h: H = owner) =>
  ok(
    send(h, "POST", "/v1/loads", {
      customerId,
      customerRef: "27125783",
      commodity: "Electronics",
      weightLbs: 9038,
      miles: 810,
      stops: twoStops(),
      rateItems: [
        { type: "linehaul", description: "Flat", amount: 2068.05 },
        { type: "fuel_surcharge", amount: 592.03 },
      ],
      ...extra,
    }),
    201,
  );

const stopsOf = (l: Rec) => l.stops as StopRec[];

// Invoice a load (POST /v1/invoices), and void an invoice.
const issue = (h: H, loadId: string, body: Record<string, unknown> = {}) =>
  send(h, "POST", "/v1/invoices", { loadId, ...body });
const voidOf = (h: H, invoiceId: string) =>
  ok(send(h, "POST", `/v1/invoices/${invoiceId}/void`, { reason: "Billed in error" }));
const getLoad = (id: string) => ok(send(owner, "GET", `/v1/loads/${id}`));

const loadEvents = async (id: string) =>
  t.db.select().from(events).where(eq(events.entityId, id)).orderBy(asc(events.id));

describe("customers", () => {
  it("creates, lists and archives customers; names are unique among active ones", async () => {
    const c = await ok(
      send(dispatcher, "POST", "/v1/customers", {
        name: "JQL Momentum",
        billingAddress: { line1: "100 Broadway", city: "Melville", state: "ny" },
        invoiceEmails: ["AP@example.com"],
      }),
      201,
    );
    expect(c).toMatchObject({
      name: "JQL Momentum",
      invoiceEmails: ["ap@example.com"],
      billingAddress: { line1: "100 Broadway", line2: null, city: "Melville", state: "NY", country: "US" },
      archived: false,
    });
    await refused(send(owner, "POST", "/v1/customers", { name: "jql momentum" }), 409, "name-taken");
    const list = await ok(send(dispatcher, "GET", "/v1/customers?q=momentum"));
    expect((list.items as Rec[]).map((r) => r.id)).toEqual([c.id]);
    const archived = await ok(send(owner, "PATCH", `/v1/customers/${c.id}`, { archived: true }));
    expect(archived.archived).toBe(true);
    await ok(send(owner, "POST", "/v1/customers", { name: "JQL Momentum" }), 201);
    await refused(send(owner, "PATCH", `/v1/customers/${c.id}`, { archived: false }), 409, "name-taken");
    // An archived customer gets no new loads.
    await refused(send(owner, "POST", "/v1/loads", { customerId: c.id }), 409, "customer-unavailable");
    // A partial update leaves the address alone; null removes it.
    const renamed = await ok(send(owner, "PATCH", `/v1/customers/${c.id}`, { name: "JQL (old)" }));
    expect(renamed.billingAddress).toMatchObject({ city: "Melville" });
    const cleared = await ok(send(owner, "PATCH", `/v1/customers/${c.id}`, { billingAddress: null }));
    expect(cleared.billingAddress).toBeNull();
  });

  it("refuses a driver customers, and shows them no load they are not hauling", async () => {
    expect((await send(driverUser, "GET", "/v1/customers")).status).toBe(403);
    expect((await ok(send(driverUser, "GET", "/v1/loads"))).items).toEqual([]);
  });
});

describe("loads", () => {
  it("creates a load with stops in their facilities' time zones and exact revenue", async () => {
    const l = await newLoad();
    expect(l).toMatchObject({
      status: "open",
      kind: "freight",
      customer: { id: customerId, name: "Landstar Dedicated" },
      customerRef: "27125783",
      miles: 810,
      rateTotal: 2660.08,
      cancellation: null,
      invoice: null,
    });
    expect(l.loadNumber).toMatch(/^LD-\d{4}-\d{4}$/);
    const [pickup, delivery] = stopsOf(l);
    expect(pickup).toMatchObject({
      position: 1,
      type: "pickup",
      timezone: "America/Chicago",
      appointmentStart: "2026-12-04T15:00:00-06:00",
      appointmentEnd: null,
      facility: { id: fortWorth, name: "Google Fort Worth", city: "Fort Worth", state: "TX" },
    });
    expect(delivery).toMatchObject({
      timezone: "America/New_York",
      appointmentStart: "2026-12-05T09:00:00-05:00",
      appointmentEnd: "2026-12-05T11:00:00-05:00",
    });
    expect(l.rateItems).toEqual([
      expect.objectContaining({ type: "linehaul", description: "Flat", amount: 2068.05 }),
      expect.objectContaining({ type: "fuel_surcharge", description: null, amount: 592.03 }),
    ]);
    const second = await newLoad();
    expect(second.loadNumber).not.toBe(l.loadNumber);
  });

  it("leaves every other field alone on a partial update (issue #20)", async () => {
    const l = await newLoad({ tags: ["Loaded"], specialInstructions: "Sealed trailer." });
    const before = await ok(send(owner, "GET", `/v1/loads/${l.id}`));
    // Notes on the load.
    const a = await ok(send(owner, "PATCH", `/v1/loads/${l.id}`, { notes: "Called the broker." }));
    expect(a.notes).toBe("Called the broker.");
    // The expense figures come only on a single read.
    const { notes: _a, updatedAt: _b, expenses: _e, billableExpenses: _f, ...rest } = before;
    const { notes: _c, updatedAt: _d, ...restAfter } = a;
    expect(restAfter).toEqual(rest);
    // Notes on one stop, both ways: the stop list and the stop route.
    const [p1, d1] = stopsOf(a);
    const b = await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}`, {
        stops: [{ id: p1?.id, notes: "Gate code 1234." }, { id: d1?.id }],
      }),
    );
    expect(b.miles).toBe(810);
    expect(b.rateTotal).toBe(2660.08);
    expect(stopsOf(b)[0]).toEqual({ ...p1, notes: "Gate code 1234." });
    expect(stopsOf(b)[1]).toEqual(d1);
    const c = await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}/stops/${d1?.id}`, { notes: "Drop the empty." }),
    );
    expect(c.miles).toBe(810);
    expect(c.specialInstructions).toBe("Sealed trailer.");
    expect(c.tags).toEqual(["loaded"]);
    expect(stopsOf(c).map((s) => s.id)).toEqual([p1?.id, d1?.id]);
    expect(stopsOf(c)[1]).toEqual({ ...d1, notes: "Drop the empty." });
    expect(stopsOf(c)[0]?.notes).toBe("Gate code 1234.");
    // Each change wrote one event naming only what changed.
    const changes = (await loadEvents(l.id))
      .filter((e) => e.type === "load.updated")
      .map((e) => (e.payload as { changed: string[] }).changed);
    expect(changes).toEqual([["notes"], ["stops"], ["stops"]]);
    // A patch that changes nothing writes nothing.
    await ok(send(owner, "PATCH", `/v1/loads/${l.id}`, { notes: "Called the broker.", miles: 810 }));
    expect((await loadEvents(l.id)).length).toBe(4);
  });

  it("adds, reorders and removes stops while keeping their ids", async () => {
    const l = await newLoad();
    const [p1, d1] = stopsOf(l);
    const b = await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}`, {
        stops: [
          { id: p1?.id },
          { type: "delivery", facilityId: fortWorth, appointmentStart: "2026-12-04T18:00" },
          { id: d1?.id },
        ],
      }),
    );
    const ids = stopsOf(b).map((s) => s.id);
    expect(ids[0]).toBe(p1?.id);
    expect(ids[2]).toBe(d1?.id);
    expect(stopsOf(b).map((s) => s.position)).toEqual([1, 2, 3]);
    const swapped = await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}`, { stops: [{ id: ids[0] }, { id: ids[2] }, { id: ids[1] }] }),
    );
    expect(stopsOf(swapped).map((s) => s.id)).toEqual([ids[0], ids[2], ids[1]]);
    const trimmed = await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}`, { stops: [{ id: ids[0] }, { id: ids[2] }] }),
    );
    expect(stopsOf(trimmed).map((s) => s.id)).toEqual([ids[0], ids[2]]);
    await refused(send(owner, "PATCH", `/v1/loads/${l.id}`, { stops: [{ id: ids[1] }] }), 400, "validation");
    await refused(
      send(owner, "PATCH", `/v1/loads/${l.id}`, { stops: [{ id: ids[0] }, { id: ids[0] }] }),
      400,
      "validation",
    );
    expect((await send(owner, "PATCH", `/v1/loads/${l.id}/stops/${ids[1]}`, { notes: "x" })).status).toBe(
      404,
    );
  });

  it("checks stop times, service types and facilities", async () => {
    const l = await newLoad({ stops: [] });
    const stop = (extra: Record<string, unknown>) =>
      send(owner, "PATCH", `/v1/loads/${l.id}`, {
        stops: [{ type: "pickup", facilityId: fortWorth, appointmentStart: "2026-12-04T15:00", ...extra }],
      });
    await refused(stop({ serviceType: "live_unload" }), 400, "validation");
    await refused(stop({ appointmentStart: "2026-03-08T02:30", facilityId: fairburn }), 400, "validation");
    await refused(stop({ appointmentStart: "2026-11-01T01:30", facilityId: fairburn }), 400, "validation");
    await refused(stop({ appointmentEnd: "2026-12-04T14:00" }), 400, "validation");
    await refused(stop({ facilityId: noZone }), 409, "facility-unavailable");
    const given = await ok(stop({ facilityId: noZone, timezone: "America/Chicago" }));
    expect(stopsOf(given)[0]?.timezone).toBe("America/Chicago");
    const offset = await ok(stop({ appointmentStart: "2026-11-01T01:30:00-05:00", facilityId: fairburn }));
    expect(stopsOf(offset)[0]?.appointmentStart).toBe("2026-11-01T01:30:00-05:00");
    // An archived facility can stay on a stop but cannot be newly named.
    const spot = await ok(
      send(owner, "POST", "/v1/facilities", {
        name: "Closing soon",
        address: { line1: "3 Main St", city: "Dallas", state: "TX" },
        timezone: "America/Chicago",
      }),
      201,
    );
    const on = await ok(stop({ facilityId: spot.id }));
    await ok(send(owner, "PATCH", `/v1/facilities/${spot.id}`, { archived: true }));
    const sid = stopsOf(on)[0]?.id;
    await ok(send(owner, "PATCH", `/v1/loads/${l.id}/stops/${sid}`, { notes: "still here" }));
    await refused(stop({ facilityId: spot.id }), 409, "facility-unavailable");
    // A facility a stop names cannot be deleted.
    await refused(send(owner, "DELETE", `/v1/facilities/${spot.id}`), 409, "facility-in-use");
    // Moved to a facility in another zone, a stop keeps its local appointment time.
    const chicago = await newLoad({
      stops: [
        {
          type: "pickup",
          facilityId: fortWorth,
          appointmentStart: "2026-12-04T08:00",
          appointmentEnd: "2026-12-04T10:00",
        },
      ],
    });
    const pickup = stopsOf(chicago)[0]?.id;
    const moved = await ok(
      send(owner, "PATCH", `/v1/loads/${chicago.id}/stops/${pickup}`, { facilityId: fairburn }),
    );
    expect(stopsOf(moved)[0]).toMatchObject({
      timezone: "America/New_York",
      appointmentStart: "2026-12-04T08:00:00-05:00",
      appointmentEnd: "2026-12-04T10:00:00-05:00",
    });
  });

  it("hides revenue without rates:read and refuses it without rates:write", async () => {
    const reader = await createUser(t, {
      username: "ld-reader",
      password: PASSWORD,
      roles: [],
      extraScopes: [SCOPE.loadsRead, SCOPE.loadsWrite, SCOPE.eventsRead],
    }).then(() => accessTokenFor(t, "ld-reader"));
    const l = await newLoad();
    const seen = await ok(send(reader.headers, "GET", `/v1/loads/${l.id}`));
    expect(seen).not.toHaveProperty("rateItems");
    expect(seen).not.toHaveProperty("rateTotal");
    await refused(
      send(reader.headers, "PATCH", `/v1/loads/${l.id}`, { rateItems: [] }),
      403,
      "insufficient_scope",
    );
    await ok(send(reader.headers, "PATCH", `/v1/loads/${l.id}`, { commodity: "Paper" }));
    // The event journals the old and new lines; only a rates:read caller is shown them.
    const changed = await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}`, { rateItems: [{ type: "tonu", amount: 250 }] }),
    );
    expect(changed.rateTotal).toBe(250);
    const last = (await loadEvents(l.id)).at(-1);
    expect(last?.payload).toMatchObject({
      changed: ["rateItems"],
      after: { rateItems: [{ type: "tonu", description: null, amount: 250 }] },
    });
    const shown = async (h: Record<string, string>) => {
      const page = await ok(send(h, "GET", `/v1/events?entityId=${l.id}`));
      return (page.items as { id: number; payload: unknown }[]).find((e) => e.id === last?.id)?.payload;
    };
    expect(await shown(owner)).toMatchObject({ after: { rateItems: [{ type: "tonu", amount: 250 }] } });
    expect(await shown(reader.headers)).toEqual({ changed: ["rateItems"], before: {}, after: {} });
    // A field the reader does see keeps its values.
    const commodity = (await loadEvents(l.id)).find(
      (e) => (e.payload as { changed: string[] }).changed?.[0] === "commodity",
    );
    const page = await ok(send(reader.headers, "GET", `/v1/events?entityId=${l.id}`));
    expect(
      (page.items as { id: number; payload: unknown }[]).find((e) => e.id === commodity?.id)?.payload,
    ).toMatchObject({
      before: { commodity: expect.anything() },
      after: { commodity: "Paper" },
    });
  });

  it("keeps revenue line ids through edits, cancel and reinstate", async () => {
    const l = await newLoad();
    const [linehaul, fuel] = l.rateItems as Rec[];
    const ids = (r: Rec) => (r.rateItems as Rec[]).map((i) => i.id);
    // Reorder, edit one field of one line, and add a line.
    const edited = await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}`, {
        rateItems: [{ id: fuel?.id, amount: 600 }, { id: linehaul?.id }, { type: "detention", amount: 75 }],
      }),
    );
    const lines = edited.rateItems as Rec[];
    expect(lines).toMatchObject([
      { id: fuel?.id, type: "fuel_surcharge", amount: 600 },
      { id: linehaul?.id, type: "linehaul", description: "Flat", amount: 2068.05 },
      { type: "detention", amount: 75 },
    ]);
    const detention = lines[2]?.id;
    expect([fuel?.id, linehaul?.id]).not.toContain(detention);
    // The list sent back unchanged, ids or not, is not a change.
    const before = (await loadEvents(l.id)).length;
    const resent = lines.map(({ type, description, amount }) => ({ type, description, amount }));
    expect(ids(await ok(send(owner, "PATCH", `/v1/loads/${l.id}`, { rateItems: resent })))).toEqual(
      ids(edited),
    );
    expect((await loadEvents(l.id)).length).toBe(before);
    // A line left out is removed; the others keep their ids.
    const fewer = await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}`, { rateItems: [{ id: linehaul?.id }, { id: detention }] }),
    );
    expect(ids(fewer)).toEqual([linehaul?.id, detention]);
    await refused(
      send(owner, "PATCH", `/v1/loads/${l.id}`, { rateItems: [{ id: fuel?.id }] }),
      400,
      "validation",
    );
    await refused(
      send(owner, "PATCH", `/v1/loads/${l.id}`, { rateItems: [{ id: detention }, { id: detention }] }),
      400,
      "validation",
    );
    await refused(
      send(owner, "PATCH", `/v1/loads/${l.id}`, { rateItems: [{ type: "lumper" }] }),
      400,
      "validation",
    );
    // A TONU fee replaces the lines while cancelled; reinstating brings back the same ids.
    const cancelled = await ok(send(owner, "PUT", `/v1/loads/${l.id}/cancellation`, { reason: "tonu" }));
    expect((cancelled.bookedRateItems as Rec[]).map((i) => i.id)).toEqual([linehaul?.id, detention]);
    await ok(send(owner, "PATCH", `/v1/loads/${l.id}`, { rateItems: [{ type: "tonu", amount: 250 }] }));
    const back = await ok(send(owner, "DELETE", `/v1/loads/${l.id}/cancellation`));
    expect(ids(back)).toEqual([linehaul?.id, detention]);
    expect(back.rateTotal).toBe(2143.05);
  });

  it("asks for rates:write when reinstating would change the revenue lines", async () => {
    await createUser(t, {
      username: "ld-canceller",
      password: PASSWORD,
      roles: [],
      extraScopes: [SCOPE.loadsRead, SCOPE.loadsCancel],
    });
    const canceller = (await accessTokenFor(t, "ld-canceller")).headers;
    // Lines untouched while cancelled: reinstating changes nothing, so loads:cancel is enough.
    const plain = await newLoad();
    await ok(send(canceller, "PUT", `/v1/loads/${plain.id}/cancellation`, { reason: "weather" }));
    expect(await ok(send(canceller, "DELETE", `/v1/loads/${plain.id}/cancellation`))).toMatchObject({
      status: "open",
    });
    // Lines replaced by a TONU fee: putting the booked lines back needs rates:write.
    const l = await newLoad();
    await ok(send(canceller, "PUT", `/v1/loads/${l.id}/cancellation`, { reason: "tonu" }));
    await ok(send(owner, "PATCH", `/v1/loads/${l.id}`, { rateItems: [{ type: "tonu", amount: 250 }] }));
    await refused(send(canceller, "DELETE", `/v1/loads/${l.id}/cancellation`), 403, "insufficient_scope");
    const still = await ok(send(owner, "GET", `/v1/loads/${l.id}`));
    expect(still).toMatchObject({ status: "cancelled", rateTotal: 250 });
    const back = await ok(send(dispatcher, "DELETE", `/v1/loads/${l.id}/cancellation`));
    expect(back).toMatchObject({ status: "open", rateTotal: 2660.08 });
    expect((await loadEvents(l.id)).at(-1)?.payload).toMatchObject({
      changed: ["status", "cancellation", "rateItems"],
      before: { status: "cancelled", cancellation: { reason: "tonu" } },
      after: { status: "open", cancellation: null },
    });
  });

  it("keeps load numbers unique per customer among loads not cancelled", async () => {
    const a = await newLoad({ loadNumber: "6385761" });
    await refused(
      send(owner, "POST", "/v1/loads", { customerId, loadNumber: "6385761" }),
      409,
      "load-number-taken",
    );
    const other = await ok(send(owner, "POST", "/v1/customers", { name: "Other Broker" }), 201);
    await ok(send(owner, "POST", "/v1/loads", { customerId: other.id, loadNumber: "6385761" }), 201);
    // Cancelled and tendered again under the same number.
    await ok(send(owner, "PUT", `/v1/loads/${a.id}/cancellation`, { reason: "customer_cancelled" }));
    const again = await ok(send(owner, "POST", "/v1/loads", { customerId, loadNumber: "6385761" }), 201);
    await refused(send(owner, "DELETE", `/v1/loads/${a.id}/cancellation`), 409, "load-number-taken");
    expect(again.loadNumber).toBe("6385761");
  });

  it("cancels, reinstates, invoices and voids", async () => {
    const l = await newLoad();
    await refused(
      send(owner, "PUT", `/v1/loads/${l.id}/cancellation`, { reason: "other" }),
      400,
      "validation",
    );
    const cancelled = await ok(
      send(dispatcher, "PUT", `/v1/loads/${l.id}/cancellation`, { reason: "weather", note: "Ice storm" }),
    );
    expect(cancelled).toMatchObject({
      status: "cancelled",
      cancellation: { reason: "weather", note: "Ice storm" },
    });
    expect(cancelled.rateTotal).toBe(2660.08);
    await refused(issue(owner, l.id), 409, "load-cancelled");
    const back = await ok(send(dispatcher, "DELETE", `/v1/loads/${l.id}/cancellation`));
    expect(back).toMatchObject({ status: "open", cancellation: null });
    // A freight load is invoiced once delivered; trips (R22) will record that.
    await refused(issue(owner, l.id), 409, "load-not-delivered");
    const tonu = await ok(send(owner, "PUT", `/v1/loads/${l.id}/cancellation`, { reason: "tonu" }));
    // The booked lines are still the load's lines: a TONU invoice needs the fee instead.
    expect(tonu.bookedRateItems).toMatchObject([{ type: "linehaul" }, { type: "fuel_surcharge" }]);
    await refused(issue(owner, l.id), 409, "load-tonu-lines");
    await ok(send(owner, "PATCH", `/v1/loads/${l.id}`, { rateItems: [{ type: "tonu", amount: 250 }] }));

    const bill = await ok(
      issue(dispatcher, l.id, { invoiceNumber: "LD-INV-1", invoicedOn: "2026-12-06" }),
      201,
    );
    const invoiced = await getLoad(l.id);
    expect(invoiced).toMatchObject({
      status: "invoiced",
      invoice: { id: bill.id, invoiceNumber: "LD-INV-1", invoicedOn: "2026-12-06", status: "issued" },
    });
    await refused(issue(owner, l.id), 409, "load-invoiced");
    // Closed: notes and tags only, and no cancel or delete.
    await ok(send(owner, "PATCH", `/v1/loads/${l.id}`, { notes: "Paid net 30", tags: ["billed"] }));
    await refused(send(owner, "PATCH", `/v1/loads/${l.id}`, { miles: 811 }), 409, "load-invoiced");
    await refused(
      send(owner, "PATCH", `/v1/loads/${l.id}`, { rateItems: [{ type: "linehaul", amount: 1 }] }),
      409,
      "load-invoiced",
    );
    const sid = stopsOf(invoiced)[0]?.id;
    await refused(
      send(owner, "PATCH", `/v1/loads/${l.id}/stops/${sid}`, { notes: "late" }),
      409,
      "load-invoiced",
    );
    // Resending the stops as they are is not a change.
    await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}`, { stops: stopsOf(invoiced).map((s) => ({ id: s.id })) }),
    );
    await refused(
      send(owner, "PUT", `/v1/loads/${l.id}/cancellation`, { reason: "tonu" }),
      409,
      "load-invoiced",
    );
    await refused(send(owner, "DELETE", `/v1/loads/${l.id}`), 409, "load-invoiced");
    await ok(send(owner, "PATCH", `/v1/invoices/${bill.id}`, { invoiceNumber: "LD-INV-2" }));
    expect((await getLoad(l.id)).invoice).toMatchObject({
      invoiceNumber: "LD-INV-2",
      invoicedOn: "2026-12-06",
    });
    await voidOf(owner, bill.id);
    expect(await getLoad(l.id)).toMatchObject({ status: "cancelled", invoice: null });
    await ok(send(owner, "PATCH", `/v1/loads/${l.id}`, { miles: 811 }));

    const changes = (await loadEvents(l.id))
      .filter((e) => e.type === "load.updated")
      .map((e) => (e.payload as { changed: string[] }).changed);
    expect(changes).toEqual([
      ["status", "cancellation"],
      ["status", "cancellation"],
      ["status", "cancellation"],
      ["rateItems"],
      ["status", "invoice", "rateItems"],
      ["notes", "tags"],
      ["invoice", "rateItems"],
      ["status", "invoice", "rateItems"],
      ["miles"],
    ]);
  });

  it("invoices a TONU, and voiding it leaves it cancelled", async () => {
    const l = await newLoad();
    await ok(send(owner, "PUT", `/v1/loads/${l.id}/cancellation`, { reason: "tonu" }));
    // The TONU fee replaces the booked lines; the load stays cancelled.
    const fee = await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}`, { rateItems: [{ type: "tonu", amount: 250 }] }),
    );
    expect(fee).toMatchObject({ status: "cancelled", rateTotal: 250 });
    const bill = await ok(issue(owner, l.id), 201);
    const inv = await getLoad(l.id);
    expect(inv.status).toBe("invoiced");
    expect((inv.invoice as { invoicedOn: string }).invoicedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await refused(send(owner, "DELETE", `/v1/loads/${l.id}/cancellation`), 409, "load-invoiced");
    await voidOf(owner, bill.id);
    const voided = await getLoad(l.id);
    expect(voided).toMatchObject({ status: "cancelled", cancellation: { reason: "tonu" } });
    // The booked rate survived the TONU fee, and reinstating puts it back.
    expect(voided.bookedRateItems).toMatchObject([
      { type: "linehaul", amount: 2068.05 },
      { type: "fuel_surcharge", amount: 592.03 },
    ]);
    const back = await ok(send(owner, "DELETE", `/v1/loads/${l.id}/cancellation`));
    expect(back).toMatchObject({ status: "open", rateTotal: 2660.08, bookedRateItems: [] });
    // A TONU invoice may add detention, but not linehaul.
    await ok(send(owner, "PUT", `/v1/loads/${l.id}/cancellation`, { reason: "tonu" }));
    await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}`, {
        rateItems: [
          { type: "tonu", amount: 250 },
          { type: "linehaul", amount: 1 },
        ],
      }),
    );
    await refused(issue(owner, l.id), 409, "load-tonu-lines");
    await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}`, {
        rateItems: [
          { type: "tonu", amount: 250 },
          { type: "detention", amount: 75 },
        ],
      }),
    );
    await ok(issue(owner, l.id), 201);
    // A cancelled load is a record, not a mistake: it is not deleted.
    const other = await newLoad();
    await ok(send(owner, "PUT", `/v1/loads/${other.id}/cancellation`, { reason: "weather" }));
    await refused(send(owner, "DELETE", `/v1/loads/${other.id}`), 409, "load-cancelled");
  });

  it("keeps administrative loads free of stops", async () => {
    await refused(
      send(owner, "POST", "/v1/loads", { customerId, kind: "administrative", stops: twoStops() }),
      400,
      "validation",
    );
    const admin = await ok(
      send(owner, "POST", "/v1/loads", {
        customerId,
        kind: "administrative",
        rateItems: [{ type: "other", description: "Weekly guarantee", amount: 1500 }],
      }),
      201,
    );
    await refused(
      send(owner, "PATCH", `/v1/loads/${admin.id}`, { stops: twoStops() }),
      409,
      "load-has-stops",
    );
    // Nothing to deliver: it is invoiced while open.
    await ok(issue(owner, admin.id), 201);
    expect((await getLoad(admin.id)).status).toBe("invoiced");
    const freight = await newLoad();
    await refused(
      send(owner, "PATCH", `/v1/loads/${freight.id}`, { kind: "administrative" }),
      409,
      "load-kind-fixed",
    );
    // The kind is fixed, so emptying a freight load cannot make it invoiceable.
    await refused(
      send(owner, "PATCH", `/v1/loads/${freight.id}`, { kind: "administrative", stops: [] }),
      409,
      "load-kind-fixed",
    );
    await ok(send(owner, "PATCH", `/v1/loads/${freight.id}`, { kind: "freight", notes: "same kind" }));
    // Nothing to bill: refused.
    const empty = await ok(send(owner, "POST", "/v1/loads", { customerId, kind: "administrative" }), 201);
    await refused(issue(owner, empty.id), 409, "load-no-revenue");
    await ok(
      send(owner, "PATCH", `/v1/loads/${empty.id}`, {
        rateItems: [
          { type: "other", amount: 100 },
          { type: "other", description: "Credit", amount: -100 },
        ],
      }),
    );
    await refused(issue(owner, empty.id), 409, "load-no-revenue");
  });

  it("lists with filters, deletes, and keeps deletes to loads:delete", async () => {
    const l = await newLoad({ loadNumber: "FIND-ME-1", tags: ["Hazmat"] });
    const byQ = await ok(send(dispatcher, "GET", "/v1/loads?q=find-me"));
    expect((byQ.items as Rec[]).map((r) => r.id)).toEqual([l.id]);
    const byTag = await ok(send(dispatcher, "GET", "/v1/loads?tag=HAZMAT"));
    expect((byTag.items as Rec[]).map((r) => r.id)).toEqual([l.id]);
    const byFacility = await ok(send(dispatcher, "GET", `/v1/loads?facilityId=${fairburn}&limit=200`));
    expect((byFacility.items as Rec[]).map((r) => r.id)).toContain(l.id);
    const cancelled = await ok(send(dispatcher, "GET", "/v1/loads?status=cancelled&limit=200"));
    expect((cancelled.items as Rec[]).every((r) => r.status === "cancelled")).toBe(true);
    // Pickup dates are the first pickup's local date: 23:30 in Fort Worth on
    // the 9th is the 10th in UTC, and still matches the 9th.
    const late = await newLoad({
      stops: [
        { ...twoStops()[0], appointmentStart: "2027-03-09T23:30" },
        { ...twoStops()[1], appointmentStart: "2027-03-11T09:00", appointmentEnd: "2027-03-11T11:00" },
      ],
    });
    const on9th = await ok(
      send(dispatcher, "GET", "/v1/loads?pickupFrom=2027-03-09&pickupTo=2027-03-09&limit=200"),
    );
    expect((on9th.items as Rec[]).map((r) => r.id)).toEqual([late.id]);
    const from10th = await ok(send(dispatcher, "GET", "/v1/loads?pickupFrom=2027-03-10&limit=200"));
    expect((from10th.items as Rec[]).map((r) => r.id)).not.toContain(late.id);
    const until8th = await ok(send(dispatcher, "GET", "/v1/loads?pickupTo=2027-03-08&limit=200"));
    expect((until8th.items as Rec[]).map((r) => r.id)).not.toContain(late.id);
    expect((until8th.items as Rec[]).map((r) => r.id)).toContain(l.id);
    expect(
      (await send(dispatcher, "GET", "/v1/loads?pickupFrom=2027-03-10&pickupTo=2027-03-09")).status,
    ).toBe(400);
    expect((await send(dispatcher, "GET", "/v1/loads?pickupFrom=03/09/2027")).status).toBe(400);
    const paged = await ok(send(dispatcher, "GET", "/v1/loads?limit=1"));
    expect(paged.nextCursor).toEqual(expect.any(String));

    expect((await send(dispatcher, "DELETE", `/v1/loads/${l.id}`)).status).toBe(403);
    expect((await send(owner, "DELETE", `/v1/loads/${l.id}`)).status).toBe(204);
    expect((await send(owner, "GET", `/v1/loads/${l.id}`)).status).toBe(404);
    const [gone] = await t.db
      .select()
      .from(events)
      .where(and(eq(events.entityId, l.id), eq(events.type, "load.deleted")));
    expect(gone?.payload).toEqual({ loadNumber: "FIND-ME-1" });
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/loads");
  await expectPages(t.app, owner, "/v1/loads?order=newest&status=open");
  await expectPages(t.app, owner, "/v1/customers");
});
