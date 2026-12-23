import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { principal } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, switchTabletsOn, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// The rest of /v1/me (decisions ME1-ME5) and driver defect reports (MA6).

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let owner: H;
let dispatcher: H;
let customerId: string;
let pickup: string;
let delivery: string;
let n = 0;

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
  return r.status === 204 ? ({} as Rec) : ((await r.json()) as Rec);
}

async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

const newTruck = async () => {
  n += 1;
  return ok(send(owner, "POST", "/v1/trucks", { unitNumber: `ME-${n}` }), 201);
};
const newTrailer = async (extra: Record<string, unknown> = {}) => {
  n += 1;
  return ok(send(owner, "POST", "/v1/trailers", { unitNumber: `MER-${n}`, type: "dry_van", ...extra }), 201);
};

// A driver with their own sign-in, linked to a driver profile, seated in a
// fresh truck unless seat is false.
async function crew(seat = true) {
  n += 1;
  const username = `me-drv-${n}`;
  await createUser(t, { username, password: PASSWORD, roles: ["driver"] });
  const [pr] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, username));
  const driver = await ok(
    send(owner, "POST", "/v1/drivers", { name: `Me Driver ${n}`, principalId: pr?.id }),
    201,
  );
  const truck = seat ? await newTruck() : null;
  if (truck) await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [driver.id] }));
  const headers = (await accessTokenFor(t, username)).headers;
  return { headers, driver, truck, principalId: pr?.id as string };
}

beforeAll(async () => {
  t = await testApp();
  await switchTabletsOn(t.db);
  await createUser(t, { username: "me-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "me-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "me-owner")).headers;
  dispatcher = (await accessTokenFor(t, "me-dispatcher")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Me Shipper" }), 201)).id;
  const place = async (name: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city: "Memphis", state: "TN" },
          lat: 35.1,
          lng: -90,
          timezone: "America/Chicago",
        }),
        201,
      )
    ).id;
  pickup = await place("Me pickup");
  delivery = await place("Me delivery");
});
afterAll(async () => {
  await t?.stop();
});

describe("preferences (ME1)", () => {
  it("keeps an optional time zone, distance unit and language, with the zone the server uses", async () => {
    const me = await crew(false);
    const before = await ok(send(me.headers, "GET", "/v1/me"));
    expect(before.preferences).toMatchObject({ timeZone: null, distanceUnit: null, language: null });
    expect(["terminal", "company", "default"]).toContain((before.preferences as Rec).effectiveTimeZoneSource);

    await refused(send(me.headers, "PATCH", "/v1/me", { timeZone: "Mars/Olympus" }), 400, "validation");
    await refused(send(me.headers, "PATCH", "/v1/me", { distanceUnit: "furlong" }), 400, "validation");
    await refused(send(me.headers, "PATCH", "/v1/me", { nickname: "x" }), 400, "validation");

    const set = await ok(
      send(me.headers, "PATCH", "/v1/me", {
        timeZone: "America/Denver",
        distanceUnit: "km",
        language: "es-MX",
        displayName: "Juan on the road",
      }),
    );
    expect(set).toMatchObject({
      displayName: "Juan on the road",
      preferences: {
        timeZone: "America/Denver",
        distanceUnit: "km",
        language: "es-MX",
        effectiveTimeZone: "America/Denver",
        effectiveTimeZoneSource: "user",
      },
    });
    const after = await ok(send(me.headers, "GET", "/v1/me"));
    expect(after.displayName).toBe("Juan on the road");
    const cleared = await ok(send(me.headers, "PATCH", "/v1/me", { timeZone: null }));
    expect((cleared.preferences as Rec).timeZone).toBeNull();
    expect((cleared.preferences as Rec).effectiveTimeZoneSource).not.toBe("user");
    expect((cleared.preferences as Rec).distanceUnit).toBe("km");
  });

  it("refuses a truck device", async () => {
    const truck = await newTruck();
    const enrolled = await enrol(t, owner, { truckId: truck.id, name: "Cab tablet" });
    const device = await unlock(t.app, enrolled.device.id, enrolled.secret);
    await refused(send(device.headers, "PATCH", "/v1/me", { distanceUnit: "km" }), 403, "insufficient_scope");
    const me = await ok(send(device.headers, "GET", "/v1/me"));
    expect((me.preferences as Rec).timeZone).toBeNull();
  });
});

describe("emergency contact and mailing address (ME4)", () => {
  it("lets a driver keep them and the office read them", async () => {
    const me = await crew(false);
    const own = await ok(
      send(me.headers, "PATCH", "/v1/me/driver", {
        emergencyContact: { name: "Maria", phone: "+1 901 555 0100", relationship: "spouse" },
        mailingAddress: { line1: "12 Oak St", city: "Memphis", state: "TN", postalCode: "38103" },
      }),
    );
    expect(own.emergencyContact).toEqual({ name: "Maria", phone: "+1 901 555 0100", relationship: "spouse" });
    expect(own.mailingAddress).toEqual({
      line1: "12 Oak St",
      line2: null,
      city: "Memphis",
      state: "TN",
      postalCode: "38103",
      country: "US",
    });
    expect(own.editableFields).toContain("emergencyContact");
    await refused(
      send(me.headers, "PATCH", "/v1/me/driver", { emergencyContact: { name: "Maria" } }),
      400,
      "validation",
    );
    const office = await ok(send(dispatcher, "GET", `/v1/drivers/${me.driver.id}`));
    expect((office.emergencyContact as Rec).name).toBe("Maria");
    const gone = await ok(send(me.headers, "PATCH", "/v1/me/driver", { mailingAddress: null }));
    expect(gone.mailingAddress).toBeNull();
  });
});

describe("equipment and trailers (ME2, ME3)", () => {
  it("shows nothing and hooks nothing for a driver not seated", async () => {
    const me = await crew(false);
    const eq0 = await ok(send(me.headers, "GET", "/v1/me/equipment"));
    expect(eq0).toMatchObject({ truck: null, trailers: [] });
    await refused(
      send(me.headers, "PUT", "/v1/me/equipment/trailers", { trailers: [] }),
      409,
      "no-equipment",
    );
  });

  it("hooks, drops and adds trailers, and the live trip follows", async () => {
    const me = await crew();
    const truck = me.truck as Rec;
    const fleetTrailer = await newTrailer();

    // A live trip on the truck.
    const load = await ok(
      send(owner, "POST", "/v1/loads", {
        customerId,
        stops: [
          { type: "pickup", facilityId: pickup, appointmentStart: "2026-12-20T08:00" },
          { type: "delivery", facilityId: delivery, appointmentStart: "2026-12-21T09:00" },
        ],
        rateItems: [{ type: "linehaul", amount: 1000 }],
      }),
      201,
    );
    const trip = await ok(
      send(dispatcher, "POST", "/v1/trips", {
        truckId: truck.id,
        driverId: me.driver.id,
        stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
      }),
      201,
    );
    await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));

    const found = await ok(
      send(me.headers, "GET", `/v1/me/equipment/trailers/available?unit=${fleetTrailer.unitNumber}`),
    );
    expect((found.items as Rec[]).map((i) => i.id)).toEqual([fleetTrailer.id]);

    const hooked = await ok(
      send(me.headers, "PUT", "/v1/me/equipment/trailers", { trailers: [{ trailerId: fleetTrailer.id }] }),
    );
    expect(hooked).toMatchObject({ truckId: truck.id, trailerIds: [fleetTrailer.id], added: [] });
    const liveTrip = await ok(send(dispatcher, "GET", `/v1/trips/${trip.id}`));
    expect((liveTrip.trailers as Rec[]).map((r) => r.id)).toEqual([fleetTrailer.id]);
    const equipment = await ok(send(me.headers, "GET", "/v1/me/equipment"));
    expect((equipment.truck as Rec).id).toBe(truck.id);
    expect((equipment.trailers as Rec[]).map((r) => r.id)).toEqual([fleetTrailer.id]);
    expect(equipment).not.toHaveProperty("trailers.0.ownerName");

    // A third party's trailer nobody recorded: owner and type are needed.
    n += 1;
    const unit = `LS-${n}`;
    await refused(
      send(me.headers, "PUT", "/v1/me/equipment/trailers", { trailers: [{ unitNumber: unit }] }),
      400,
      "validation",
    );
    const added = await ok(
      send(me.headers, "PUT", "/v1/me/equipment/trailers", {
        trailers: [{ unitNumber: unit, ownerName: "Landstar", ownership: "carrier", type: "dry_van" }],
        dropFacilityId: pickup,
      }),
    );
    expect(added.trailerIds).toHaveLength(1);
    expect(added.added).toEqual(added.trailerIds);
    const newOne = await ok(send(owner, "GET", `/v1/trailers/${(added.added as string[])[0]}`));
    expect(newOne).toMatchObject({
      unitNumber: unit,
      ownerName: "Landstar",
      ownership: "carrier",
      needsReview: true,
      addedBy: me.principalId,
    });
    // The fleet trailer was dropped at the pickup, and is free to find again.
    const free = await ok(
      send(me.headers, "GET", `/v1/me/equipment/trailers/available?unit=${fleetTrailer.unitNumber}`),
    );
    expect((free.items as Rec[])[0]).toMatchObject({ id: fleetTrailer.id, droppedFacilityId: pickup });

    // The same unit and owner again is the same trailer, not a second one.
    const again = await ok(
      send(me.headers, "PUT", "/v1/me/equipment/trailers", {
        trailers: [{ unitNumber: unit.toLowerCase(), ownerName: "landstar" }],
      }),
    );
    expect(again).toMatchObject({ trailerIds: added.trailerIds, added: [] });
    // The bare number finds the only trailer recorded by it.
    const bare = await ok(
      send(me.headers, "PUT", "/v1/me/equipment/trailers", { trailers: [{ unitNumber: unit }] }),
    );
    expect(bare).toMatchObject({ trailerIds: added.trailerIds, added: [] });
    // Another owner by the same number is another trailer (issue #88).
    const schneider = await ok(
      send(me.headers, "PUT", "/v1/me/equipment/trailers", {
        trailers: [{ unitNumber: unit, ownerName: "Schneider", ownership: "carrier", type: "dry_van" }],
      }),
    );
    expect(schneider.added).toHaveLength(1);
    expect(schneider.trailerIds).not.toEqual(added.trailerIds);
    // Now the bare number is ambiguous: the driver names the owner.
    await refused(
      send(me.headers, "PUT", "/v1/me/equipment/trailers", { trailers: [{ unitNumber: unit }] }),
      400,
      "validation",
    );
    const listed = await ok(send(me.headers, "GET", `/v1/me/equipment/trailers/available?unit=${unit}`));
    expect((listed.items as Rec[]).map((r) => r.ownerName)).toEqual(["Landstar"]);
    // The fleet's own number under a third party's name is that party's trailer.
    const theirs = await ok(
      send(me.headers, "PUT", "/v1/me/equipment/trailers", {
        trailers: [
          {
            unitNumber: fleetTrailer.unitNumber,
            ownerName: "Landstar",
            ownership: "carrier",
            type: "dry_van",
          },
        ],
      }),
    );
    expect(theirs.added).toHaveLength(1);
    expect(theirs.trailerIds).not.toEqual([fleetTrailer.id]);
    // And the bare fleet number still means the fleet's own.
    const fleetAgain = await ok(
      send(me.headers, "PUT", "/v1/me/equipment/trailers", {
        trailers: [{ unitNumber: fleetTrailer.unitNumber }],
      }),
    );
    expect(fleetAgain.trailerIds).toEqual([fleetTrailer.id]);
  });

  it("hooks a trailer the records place on another truck, and refuses one out of service", async () => {
    const a = await crew();
    const b = await crew();
    const shared = await newTrailer();
    await ok(send(a.headers, "PUT", "/v1/me/equipment/trailers", { trailers: [{ trailerId: shared.id }] }));
    const moved = await ok(
      send(b.headers, "PUT", "/v1/me/equipment/trailers", { trailers: [{ trailerId: shared.id }] }),
    );
    expect(moved.trailerIds).toEqual([shared.id]);
    const aNow = await ok(send(a.headers, "GET", "/v1/me/equipment"));
    expect(aNow.trailers).toEqual([]);

    const broken = await newTrailer();
    await ok(
      send(owner, "PATCH", `/v1/trailers/${broken.id}`, { outOfService: true, outOfServiceReason: "Axle" }),
    );
    await refused(
      send(b.headers, "PUT", "/v1/me/equipment/trailers", { trailers: [{ trailerId: broken.id }] }),
      409,
      "asset-unavailable",
    );
  });

  it("lets a driver change the others while a hooked trailer is out of service", async () => {
    const me = await crew();
    const [a, b, c, broken] = [
      await newTrailer(),
      await newTrailer(),
      await newTrailer(),
      await newTrailer(),
    ];
    const hook = (...ids: string[]) =>
      send(me.headers, "PUT", "/v1/me/equipment/trailers", {
        trailers: ids.map((trailerId) => ({ trailerId })),
      });
    const outOfService = (id: string) =>
      ok(send(owner, "PATCH", `/v1/trailers/${id}`, { outOfService: true }));
    await ok(hook(a.id, b.id));
    const trip = await ok(
      send(dispatcher, "POST", "/v1/trips", {
        truckId: me.truck?.id,
        driverId: me.driver.id,
        // The trip does not have A: the office left it off.
        trailerIds: [b.id],
        stops: [{ kind: "waypoint", facilityId: pickup }],
      }),
      201,
    );
    await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    const onTrip = async () =>
      ((await ok(send(dispatcher, "GET", `/v1/trips/${trip.id}`))).trailers as Rec[]).map((r) => r.id);
    await outOfService(a.id);
    await outOfService(broken.id);

    // Drop B and keep A; hook C behind A; swap their places.
    expect((await ok(hook(a.id))).trailerIds).toEqual([a.id]);
    expect(await onTrip()).toEqual([a.id]);
    expect((await ok(hook(a.id, c.id))).trailerIds).toEqual([a.id, c.id]);
    expect((await ok(hook(c.id, a.id))).trailerIds).toEqual([c.id, a.id]);
    expect(await onTrip()).toEqual([c.id, a.id]);
    // One newly hooked must be in service, and nothing changes.
    await refused(hook(c.id, a.id, broken.id), 409, "asset-unavailable");
    expect(await onTrip()).toEqual([c.id, a.id]);
    // The office can change the rest of the trip too, but add no broken trailer.
    const patch = (ids: string[]) => send(dispatcher, "PATCH", `/v1/trips/${trip.id}`, { trailerIds: ids });
    await refused(patch([a.id, broken.id]), 409, "asset-unavailable");
    await ok(patch([a.id]));
    // Another truck would hook the broken one anew.
    const other = await newTruck();
    await refused(
      send(dispatcher, "PATCH", `/v1/trips/${trip.id}`, { truckId: other.id }),
      409,
      "asset-unavailable",
    );
    // Once dropped, A is not hooked again.
    await ok(hook(c.id));
    await refused(hook(c.id, a.id), 409, "asset-unavailable");
  });
});

describe("the trailers of a truck's trips", () => {
  const ids = (r: Rec) => (r.trailers as Rec[]).map((x) => x.id);
  const hook = (h: H, ...trailers: Rec[]) =>
    ok(send(h, "PUT", "/v1/me/equipment/trailers", { trailers: trailers.map((x) => ({ trailerId: x.id })) }));
  const read = (id: string) => ok(send(dispatcher, "GET", `/v1/trips/${id}`));
  const patch = (id: string, body: unknown) => ok(send(dispatcher, "PATCH", `/v1/trips/${id}`, body));
  const newTrip = (body: Record<string, unknown>) =>
    ok(
      send(dispatcher, "POST", "/v1/trips", { stops: [{ kind: "waypoint", facilityId: pickup }], ...body }),
      201,
    );
  const dispatch = (id: string) => ok(send(dispatcher, "PUT", `/v1/trips/${id}/dispatch`));

  it("keeps a picked trailer on the trip under way until it is hooked or replaced", async () => {
    const me = await crew();
    const truck = me.truck as Rec;
    const [wrong, planned, second, other] = [
      await newTrailer(),
      await newTrailer(),
      await newTrailer(),
      await newTrailer(),
    ];
    await hook(me.headers, wrong);
    const trip = await newTrip({
      truckId: truck.id,
      driverId: me.driver.id,
      trailerIds: [planned.id, second.id],
    });
    expect(trip.trailersFollowTruck).toBe(false);
    await dispatch(trip.id);
    // The wrong one dropped first, then the planned ones hooked one by one, the second first.
    await hook(me.headers);
    expect(ids(await read(trip.id))).toEqual([planned.id, second.id]);
    await hook(me.headers, second);
    expect(ids(await read(trip.id))).toEqual([planned.id, second.id]);
    // One not planned takes the place of the one still waited for.
    await hook(me.headers, second, other);
    expect(ids(await read(trip.id))).toEqual([second.id, other.id]);
    // One that was hooked and is dropped leaves the trip.
    await hook(me.headers, other);
    expect(ids(await read(trip.id))).toEqual([other.id]);
    expect((await read(trip.id)).trailersFollowTruck).toBe(false);
  });

  it("changes the trailers of later trips that only follow the truck", async () => {
    const me = await crew();
    const truck = me.truck as Rec;
    const [first, next, picked] = [await newTrailer(), await newTrailer(), await newTrailer()];
    await hook(me.headers, first);
    const on = { truckId: truck.id, driverId: me.driver.id };
    const live = await newTrip(on);
    await dispatch(live.id);
    // Brought by the truck; filled in by an app from the truck; picked; kept on purpose.
    const brought = await newTrip(on);
    const filled = await newTrip({ ...on, trailerIds: [first.id] });
    const chosen = await newTrip({ ...on, trailerIds: [picked.id] });
    const kept = await newTrip({ ...on, trailerIds: [first.id], trailersFollowTruck: false });
    expect([live, brought, filled, chosen, kept].map((x) => x.trailersFollowTruck)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);

    await hook(me.headers, next);
    expect(ids(await read(live.id))).toEqual([next.id]);
    expect(ids(await read(brought.id))).toEqual([next.id]);
    expect(ids(await read(filled.id))).toEqual([next.id]);
    expect(ids(await read(chosen.id))).toEqual([picked.id]);
    expect(ids(await read(kept.id))).toEqual([first.id]);

    // The office's change of the truck counts as well, but not for the trip under way.
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/trailers`, { trailerIds: [first.id] }));
    expect(ids(await read(brought.id))).toEqual([first.id]);
    expect(ids(await read(live.id))).toEqual([next.id]);
    // Taken by another truck, it leaves the trips that followed the first one.
    const them = await crew();
    await hook(them.headers, first);
    expect(ids(await read(brought.id))).toEqual([]);
    await hook(me.headers, next);

    // Saying the same list again keeps following; another list is picked; true follows again.
    expect((await patch(brought.id, { trailerIds: [next.id] })).trailersFollowTruck).toBe(true);
    expect((await patch(brought.id, { trailerIds: [picked.id] })).trailersFollowTruck).toBe(false);
    const again = await patch(brought.id, { trailersFollowTruck: true });
    expect(again).toMatchObject({ trailersFollowTruck: true });
    expect(ids(again)).toEqual([next.id]);
    await refused(
      send(dispatcher, "PATCH", `/v1/trips/${brought.id}`, {
        trailersFollowTruck: true,
        trailerIds: [picked.id],
      }),
      400,
      "validation",
    );
    // Another truck brings its own; a picked trailer stays.
    const theirs = (them.truck as Rec).id;
    expect(ids(await patch(brought.id, { truckId: theirs }))).toEqual([first.id]);
    expect(ids(await patch(chosen.id, { truckId: theirs }))).toEqual([picked.id]);
    // false with another truck keeps them.
    const keep = await patch(filled.id, { truckId: theirs, trailersFollowTruck: false });
    expect(keep.trailersFollowTruck).toBe(false);
    expect(ids(keep)).toEqual([next.id]);
    // Under way, another truck takes over what the first one was pulling.
    const spare = await newTruck();
    const taken = await patch(live.id, { truckId: spare.id });
    expect(taken.trailersFollowTruck).toBe(false);
    expect(ids(taken)).toEqual([next.id]);
    // With no truck there is nothing to follow.
    const none = await patch(brought.id, { truckId: null });
    expect(none).toMatchObject({ trailersFollowTruck: false, trailers: [] });
    await refused(
      send(dispatcher, "PATCH", `/v1/trips/${brought.id}`, { trailersFollowTruck: true }),
      400,
      "validation",
    );
  });

  it("catches up when a trip comes back before dispatch", async () => {
    const me = await crew();
    const truck = me.truck as Rec;
    const [first, next] = [await newTrailer(), await newTrailer()];
    await hook(me.headers, first);
    const undone = await newTrip({ truckId: truck.id, driverId: me.driver.id });
    const cancelled = await newTrip({ truckId: truck.id, driverId: me.driver.id });
    const sent = await newTrip({ truckId: truck.id, driverId: me.driver.id });
    await dispatch(sent.id);
    await ok(send(dispatcher, "PUT", `/v1/trips/${sent.id}/cancellation`, { reason: "weather" }));
    await dispatch(undone.id);
    await ok(send(dispatcher, "PUT", `/v1/trips/${cancelled.id}/cancellation`, { reason: "weather" }));
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/trailers`, { trailerIds: [next.id] }));
    expect(ids(await read(undone.id))).toEqual([first.id]);
    expect(ids(await ok(send(dispatcher, "DELETE", `/v1/trips/${undone.id}/dispatch`)))).toEqual([next.id]);
    expect(ids(await ok(send(dispatcher, "DELETE", `/v1/trips/${cancelled.id}/cancellation`)))).toEqual([
      next.id,
    ]);
    // One that was dispatched is dispatched again with them, whoever has the old one.
    const them = await crew();
    await hook(them.headers, first);
    await dispatch((await newTrip({ truckId: (them.truck as Rec).id, driverId: them.driver.id })).id);
    const back = await ok(send(dispatcher, "DELETE", `/v1/trips/${sent.id}/cancellation`));
    expect(back.status).toBe("dispatched");
    expect(ids(back)).toEqual([next.id]);
  });

  it("dispatches the next trip by itself with what the truck pulls by then", async () => {
    const me = await crew();
    const [first, next] = [await newTrailer(), await newTrailer()];
    await hook(me.headers, first);
    const on = { truckId: (me.truck as Rec).id, driverId: me.driver.id };
    const load = await ok(
      send(owner, "POST", "/v1/loads", {
        customerId,
        stops: ["pickup", "delivery"].map((type) => ({
          type,
          facilityId: pickup,
          appointmentStart: new Date().toISOString(),
        })),
        rateItems: [{ type: "linehaul", amount: 1000 }],
      }),
      201,
    );
    const one = await newTrip({
      ...on,
      stops: (load.stops as Rec[]).map((x) => ({ loadStopId: x.id })),
    });
    const two = await newTrip({ ...on, previousTripId: one.id });
    await dispatch(one.id);
    await hook(me.headers, next);
    const at = new Date().toISOString();
    for (const stop of one.stops as Rec[]) {
      await ok(
        send(dispatcher, "PATCH", `/v1/trips/${one.id}/stops/${stop.id}`, {
          actualArrival: at,
          actualDeparture: at,
        }),
      );
    }
    expect((await read(one.id)).status).toBe("delivered");
    const after = await read(two.id);
    expect(after.status).toBe("dispatched");
    expect(ids(after)).toEqual([next.id]);
  });
});

describe("defects (MA6)", () => {
  it("lets a driver report a defect on their own equipment, and an unsafe one takes the unit out of service", async () => {
    const me = await crew();
    const truck = me.truck as Rec;
    const other = await newTruck();
    await refused(
      send(me.headers, "POST", "/v1/me/defects", {
        truckId: other.id,
        category: "brakes",
        description: "Soft",
      }),
      422,
      "link-unavailable",
    );
    await refused(
      send(me.headers, "POST", "/v1/me/defects", { category: "brakes", description: "Soft" }),
      400,
      "validation",
    );
    const d = await ok(
      send(me.headers, "POST", "/v1/me/defects", {
        truckId: truck.id,
        category: "brakes",
        description: "Brake pedal goes soft",
        unsafe: true,
        odometer: 401_000,
      }),
      201,
    );
    expect(d).toMatchObject({
      truckId: truck.id,
      unitNumber: truck.unitNumber,
      status: "open",
      unsafe: true,
      outOfService: true,
      reportedByDriverIds: [me.driver.id],
    });
    const t1 = await ok(send(owner, "GET", `/v1/trucks/${truck.id}`));
    expect(t1.outOfService).toBe(true);
    const mine = await ok(send(me.headers, "GET", "/v1/me/equipment"));
    expect((mine.defects as Rec[]).map((x) => x.id)).toEqual([d.id]);
    expect(mine.due).toEqual([]);
    await ok(send(me.headers, "GET", `/v1/me/defects/${d.id}`));
    // The office reads every defect; a driver not on that equipment does not.
    const listed = await ok(send(owner, "GET", `/v1/maintenance/defects?truckId=${truck.id}`));
    expect((listed.items as Rec[]).map((x) => x.id)).toEqual([d.id]);
    const stranger = await crew();
    await refused(send(stranger.headers, "GET", `/v1/me/defects/${d.id}`), 404, "not-found");
    await refused(send(me.headers, "GET", "/v1/maintenance/defects"), 403, "insufficient_scope");

    // A work order repairs it: scheduled while open, resolved when completed,
    // and the truck goes back in service.
    const m = await ok(
      send(owner, "POST", "/v1/maintenance", {
        truckId: truck.id,
        category: "brakes",
        description: "Brake repair",
        defectIds: [d.id],
      }),
      201,
    );
    expect(m.defectIds).toEqual([d.id]);
    expect((await ok(send(owner, "GET", `/v1/maintenance/defects/${d.id}`))).status).toBe("scheduled");
    await refused(
      send(owner, "POST", `/v1/maintenance/defects/${d.id}/close`, { note: "Fine" }),
      409,
      "defect-state",
    );
    await ok(send(owner, "POST", `/v1/maintenance/${m.id}/complete`, {}));
    const fixed = await ok(send(owner, "GET", `/v1/maintenance/defects/${d.id}`));
    expect(fixed).toMatchObject({ status: "resolved", outOfService: false });
    expect((fixed.resolved as Rec).resolution).toBe("repaired");
    const t2 = await ok(send(owner, "GET", `/v1/trucks/${truck.id}`));
    expect(t2.outOfService).toBe(false);
  });

  it("carries open defects to the next driver, who acknowledges them, and the office can close one", async () => {
    const first = await crew();
    const truck = first.truck as Rec;
    const d = await ok(
      send(first.headers, "POST", "/v1/me/defects", {
        truckId: truck.id,
        category: "body",
        description: "Mirror cracked",
      }),
      201,
    );
    expect(d.outOfService).toBe(false);
    // The next driver takes the truck over.
    const next = await crew(false);
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [next.driver.id] }));
    const theirs = await ok(send(next.headers, "GET", "/v1/me/equipment"));
    expect((theirs.defects as Rec[]).map((x) => x.id)).toEqual([d.id]);
    const ack = await ok(send(next.headers, "POST", `/v1/me/defects/${d.id}/acknowledge`));
    expect(ack.acknowledgements).toHaveLength(1);
    expect((ack.acknowledgements as Rec[])[0]).toMatchObject({ driverId: next.driver.id });
    const twice = await ok(send(next.headers, "POST", `/v1/me/defects/${d.id}/acknowledge`));
    expect(twice.acknowledgements).toHaveLength(1);
    // The first driver is off the truck now.
    await refused(send(first.headers, "POST", `/v1/me/defects/${d.id}/acknowledge`), 404, "not-found");

    const closed = await ok(
      send(owner, "POST", `/v1/maintenance/defects/${d.id}/close`, { note: "Cosmetic; safe to drive" }),
    );
    expect(closed).toMatchObject({
      status: "resolved",
      resolved: { resolution: "no_repair_needed", note: "Cosmetic; safe to drive" },
    });
  });

  it("lets a truck device report a defect on its truck", async () => {
    const truck = await newTruck();
    const enrolled = await enrol(t, owner, { truckId: truck.id, name: "Cab tablet" });
    const device = await unlock(t.app, enrolled.device.id, enrolled.secret);
    const d = await ok(
      send(device.headers, "POST", "/v1/me/defects", {
        truckId: truck.id,
        category: "tires",
        description: "Steer tyre worn",
      }),
      201,
    );
    expect(d.truckId).toBe(truck.id);
  });
});

describe("sign out everywhere (ME5)", () => {
  it("ends the caller's own sessions and refresh tokens in built-in mode", async () => {
    const me = await crew(false);
    const res = await ok(send(me.headers, "POST", "/v1/me/sign-out-everywhere"));
    expect(res).toMatchObject({ sessions: expect.any(Number), refreshTokens: expect.any(Number) });
  });
});
