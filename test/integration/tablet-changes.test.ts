import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { paletteOf } from "../../src/email/palette.js";
import type { ChangePart, Versions } from "../../src/me/changes.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// How a truck's tablet learns that what it shows has changed, and what it
// tells the office about itself (docs/operations/truck-tablets.md).

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let owner: H;
let driver: H;
let n = 0;
let stops: { from: string; to: string; customer: string };

const send = (h: H, method: string, path: string, body?: unknown) =>
  t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
async function ok(res: Response | Promise<Response>, status = 200): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (r.status === 204 ? {} : await r.json()) as Rec;
}

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "boss", password: "correct horse battery", roles: ["owner"] });
  await createUser(t, { username: "drv", password: "correct horse battery", roles: ["driver"] });
  owner = (await accessTokenFor(t, "boss")).headers;
  driver = (await accessTokenFor(t, "drv")).headers;
  const place = async (name: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city: "Fort Worth", state: "TX" },
          lat: 33,
          lng: -97,
          timezone: "America/Chicago",
        }),
        201,
      )
    ).id;
  stops = {
    from: await place("From"),
    to: await place("To"),
    customer: (await ok(send(owner, "POST", "/v1/customers", { name: "Acme" }), 201)).id,
  };
});
afterAll(async () => {
  await t?.stop();
});

async function cab() {
  n += 1;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `CH-${n}` }), 201);
  const { device, secret } = await enrol(t, owner, { truckId: truck.id, name: "Cab" });
  return {
    truckId: truck.id,
    deviceId: device.id,
    headers: (await unlock(t.app, device.id, secret)).headers,
  };
}
async function tripFor(truckId: string) {
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId: stops.customer,
      stops: [
        { type: "pickup", facilityId: stops.from, appointmentStart: "2027-01-04T15:00" },
        { type: "delivery", facilityId: stops.to, appointmentStart: "2027-01-05T09:00" },
      ],
    }),
    201,
  );
  const trip = await ok(
    send(owner, "POST", "/v1/trips", {
      truckId,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  return { load, trip };
}
const versions = async (h: H) => (await ok(send(h, "GET", "/v1/me/changes"))) as unknown as Versions;
const differing = (a: Versions, b: Versions) =>
  (Object.keys(a) as ChangePart[]).filter((k) => a[k] !== b[k]).sort();

describe("what has changed", () => {
  it("gives a new version of the part that changed, and only of it", async () => {
    const me = await cab();
    let was = await versions(me.headers);
    expect(await versions(me.headers)).toEqual(was);
    const step = async (parts: ChangePart[], change: () => Promise<unknown>) => {
      await change();
      const now = await versions(me.headers);
      expect(differing(was, now)).toEqual(parts);
      was = now;
    };
    let made = {} as Awaited<ReturnType<typeof tripFor>>;
    await step(["trip"], async () => {
      made = await tripFor(me.truckId);
    });
    await step(["trip"], () =>
      ok(send(owner, "PATCH", `/v1/loads/${made.load.id}`, { specialInstructions: "Door 4" })),
    );
    await step(["trip"], () => ok(send(owner, "PATCH", `/v1/facilities/${stops.to}`, { name: "To, new" })));
    await step(["trip"], () =>
      ok(
        send(owner, "PATCH", `/v1/trips/${made.trip.id}/stops/${(made.trip.stops as Rec[])[0]?.id}`, {
          eta: "2027-01-04T16:00:00Z",
        }),
      ),
    );
    await step(["crew"], async () => {
      const who = await ok(send(owner, "POST", "/v1/drivers", { name: "Dale" }), 201);
      await ok(send(owner, "PUT", `/v1/trucks/${me.truckId}/roster`, { driverIds: [who.id] }));
    });
    let tip = {} as Rec;
    await step(["tips"], async () => {
      tip = await ok(
        send(owner, "POST", "/v1/facility-tips", {
          facilityId: stops.from,
          topic: "hazard",
          text: "Low wire",
        }),
        201,
      );
    });
    await step(["tips"], () =>
      ok(send(owner, "PATCH", `/v1/facility-tips/${tip.id}`, { text: "Low wire, east" })),
    );
    // What the crew's own records say, seated or on the trip.
    const other = await ok(send(owner, "POST", "/v1/drivers", { name: "Robin" }), 201);
    await step(["trip"], () => ok(send(owner, "PATCH", `/v1/trips/${made.trip.id}`, { driverId: other.id })));
    await step(["trip"], () => ok(send(owner, "PATCH", `/v1/drivers/${other.id}`, { name: "Robin B" })));
    // The units and their defects.
    const van = await ok(
      send(owner, "POST", "/v1/trailers", { unitNumber: `CHT-${n}`, type: "dry_van" }),
      201,
    );
    // The trip, not dispatched yet, takes what its truck pulls.
    await step(["equipment", "trip"], () =>
      ok(send(owner, "PUT", `/v1/trucks/${me.truckId}/trailers`, { trailerIds: [van.id] })),
    );
    await step(["equipment"], () => ok(send(owner, "PATCH", `/v1/trailers/${van.id}`, { plate: "TRL 9" })));
    await step(["equipment"], () => ok(send(owner, "PATCH", `/v1/trucks/${me.truckId}`, { plate: "TRK 9" })));
    await step(["choices", "equipment"], () =>
      ok(send(owner, "PATCH", `/v1/trucks/${me.truckId}/tablet-settings`, { defects: true })),
    );
    await step(["equipment"], () =>
      ok(
        send(me.headers, "POST", "/v1/me/defects", {
          trailerId: van.id,
          category: "tires",
          description: "Flat",
        }),
        201,
      ),
    );
    await step(["choices"], () =>
      ok(send(owner, "PATCH", `/v1/trucks/${me.truckId}/tablet-settings`, { photos: true })),
    );
    await step(["brand"], () => ok(send(owner, "PATCH", "/v1/system/brand", { mainColor: "#AA3300" })));
    // Another truck's trip is not this one's business.
    await step([], async () => tripFor((await cab()).truckId));
    // Its stops' tips go with it.
    await step(["tips", "trip"], () =>
      ok(send(owner, "PATCH", `/v1/trips/${made.trip.id}`, { truckId: null })),
    );
  });

  it("says nothing of trips to a tablet that may not see them", async () => {
    const me = await cab();
    await tripFor(me.truckId);
    const off = { trip: false, checkCalls: false, trailers: false, hours: false };
    await ok(send(owner, "PATCH", `/v1/trucks/${me.truckId}/tablet-settings`, off));
    expect(await versions(me.headers)).toMatchObject({ trip: null, tips: null });
  });

  it("is for a truck's tablet alone", async () => {
    for (const h of [owner, driver]) {
      expect((await send(h, "GET", "/v1/me/changes")).status).toBe(403);
      expect((await send(h, "GET", "/v1/me/changes/stream")).status).toBe(403);
      expect((await send(h, "PUT", "/v1/me/health", { appVersion: "1" })).status).toBe(403);
    }
    expect((await send({}, "GET", "/v1/me/changes/stream")).status).toBe(401);
  });
});

describe("the stream", () => {
  async function open(h: H, last?: string) {
    const res = await t.app.request("/v1/me/changes/stream", {
      headers: { ...h, ...(last ? { "last-event-id": last } : {}) },
    });
    expect(res.status).toBe(200);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const got: Versions[] = [];
    let ended = false;
    void (async () => {
      let text = "";
      for (;;) {
        const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
        if (done) break;
        text += new TextDecoder().decode(value);
        const frames = text.split("\n\n");
        text = frames.pop() ?? "";
        for (const f of frames) {
          const data = f.split("\n").find((l) => l.startsWith("data: "));
          if (data) got.push(JSON.parse(data.slice(6)));
        }
      }
      ended = true;
    })();
    return { got, ended: () => ended, close: () => reader.cancel() };
  }

  it("opens with the versions, whatever id it resumes from, and sends a trip's change at once", async () => {
    const me = await cab();
    const idle = t.eventBus.subscriberCount();
    const stream = await open(me.headers, "9007199254740991".slice(0, 13));
    await expect.poll(() => stream.got.length).toBe(1);
    expect(stream.got[0]).toEqual(await versions(me.headers));
    // Well inside the 20 seconds between looks, so the event woke it.
    await tripFor(me.truckId);
    await expect.poll(() => stream.got.length, { timeout: 5000 }).toBeGreaterThan(1);
    await expect
      .poll(async () => stream.got.at(-1)?.trip === (await versions(me.headers)).trip, { timeout: 5000 })
      .toBe(true);
    expect(differing(stream.got[0] as Versions, stream.got.at(-1) as Versions)).toContain("trip");
    await stream.close();
    await expect.poll(() => t.eventBus.subscriberCount()).toBe(idle);
  });

  it("ends a tablet's last stream when it connects again, so lost connections do not add up", async () => {
    const me = await cab();
    const idle = t.eventBus.subscriberCount();
    let last = await open(me.headers);
    // More than the 5 streams one caller may hold.
    for (let i = 0; i < 7; i++) {
      const next = await open(me.headers);
      await expect.poll(last.ended).toBe(true);
      last = next;
    }
    await expect.poll(() => last.got.length).toBe(1);
    expect(t.eventBus.subscriberCount()).toBe(idle + 1);
    // Another truck's stream is its own.
    const other = await open((await cab()).headers);
    await expect.poll(() => other.got.length).toBe(1);
    expect(last.ended()).toBe(false);
    await last.close();
    await other.close();
    await expect.poll(() => t.eventBus.subscriberCount()).toBe(idle);
  });
});

describe("how the tablet is doing", () => {
  it("shows the office its last report and when it was last seen", async () => {
    const me = await cab();
    const device = () => ok(send(owner, "GET", `/v1/devices/${me.deviceId}`));
    expect((await device()).health).toBeNull();
    const first = {
      batteryPercent: 81,
      onPower: true,
      appVersion: "1.2.0",
      osVersion: "Android 16",
      unsent: 0,
    };
    await ok(send(me.headers, "PUT", "/v1/me/health", first), 204);
    expect(await device()).toMatchObject({
      health: { ...first, reportedAt: expect.stringMatching(/Z$/) },
      lastSeenAt: expect.stringMatching(/Z$/),
    });
    await ok(send(me.headers, "PUT", "/v1/me/health", { appVersion: "1.2.1", batteryPercent: null }), 204);
    expect((await device()).health).toMatchObject({
      appVersion: "1.2.1",
      batteryPercent: null,
      onPower: null,
      unsent: null,
    });
    const list = await ok(send(owner, "GET", `/v1/devices?truckId=${me.truckId}`));
    expect((list.items as Rec[])[0]?.health).toMatchObject({ appVersion: "1.2.1" });
    for (const bad of [{}, { appVersion: "1", batteryPercent: 101 }, { appVersion: "1", unsent: -1 }])
      expect((await send(me.headers, "PUT", "/v1/me/health", bad)).status).toBe(400);
  });
});

describe("the company's look", () => {
  it("gives every signed-in app the name, main color and logo", async () => {
    await ok(send(owner, "PATCH", "/v1/system/brand", { displayName: "Oak Freight", mainColor: "#0A7B55" }));
    const png = Buffer.alloc(33);
    png.write("89504e470d0a1a0a0000000d49484452", 0, "hex");
    png.writeUInt32BE(40, 16);
    png.writeUInt32BE(20, 20);
    const set = await t.app.request("/v1/system/brand/logo", {
      method: "PUT",
      headers: { ...owner, "content-type": "image/png" },
      body: png,
    });
    expect(set.status, await set.clone().text()).toBe(200);
    const me = await cab();
    for (const h of [me.headers, driver, owner]) {
      const { brand } = (await ok(send(h, "GET", "/v1/me"))) as unknown as {
        brand: { name: string; mainColor: string; logoUrl: string };
      };
      expect(brand).toMatchObject({ name: "Oak Freight", mainColor: "#0a7b55" });
      expect((await t.app.request(brand.logoUrl)).headers.get("content-type")).toBe("image/png");
    }
    for (const bad of ["red", "#fff", "#12345g", "#1234567"])
      expect((await send(owner, "PATCH", "/v1/system/brand", { mainColor: bad })).status).toBe(400);
    expect((await send(driver, "PATCH", "/v1/system/brand", { mainColor: "#000000" })).status).toBe(403);
    const colors = { mainColor: "#d3202f", menuColor: "#1d2f66" };
    const palette = paletteOf(colors.mainColor, colors.menuColor);
    const tried = await ok(
      send(owner, "GET", "/v1/system/brand/palettes?mainColor=%23D3202F&menuColor=%231d2f66"),
    );
    expect(tried.palette).toEqual(palette);
    expect((tried.schemes as Rec[]).map((s) => s.name)).toEqual([
      "deep",
      "same",
      "charcoal",
      "neighbor",
      "opposite",
    ]);
    expect((tried.schemes as Rec[])[0]?.palette).toEqual(paletteOf(colors.mainColor));
    expect((await send(owner, "GET", "/v1/system/brand/palettes")).status).toBe(400);
    expect((await send(driver, "GET", "/v1/system/brand/palettes?mainColor=%23d3202f")).status).toBe(403);
    expect(
      await ok(send(owner, "PATCH", "/v1/system/brand", { menuColor: colors.menuColor.toUpperCase() })),
    ).toMatchObject({ mainColor: "#0a7b55", menuColor: colors.menuColor });
    expect(await ok(send(owner, "PATCH", "/v1/system/brand", colors))).toMatchObject({ ...colors, palette });
    for (const h of [me.headers, driver, owner])
      expect((await ok(send(h, "GET", "/v1/me"))).brand).toMatchObject({ ...colors, palette });
    expect((await ok(t.app.request("/v1/brand"))).brand).toMatchObject({ ...colors, palette });

    // A menu color never stands alone.
    expect(await ok(send(owner, "PATCH", "/v1/system/brand", { mainColor: null }))).toMatchObject({
      mainColor: null,
      menuColor: null,
      palette: null,
      displayName: "Oak Freight",
    });
    expect((await send(owner, "PATCH", "/v1/system/brand", { menuColor: "#1d2f66" })).status).toBe(400);
  });
});
