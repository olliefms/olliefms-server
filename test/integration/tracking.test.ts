import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emailMessage, principal, trip as tripTable } from "../../src/db/schema/index.js";
import { paletteOf } from "../../src/email/palette.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Broker tracking links (R26, decisions B5 to B11, B17): customer defaults
// copied onto new loads, the per-load switches, the public page and JSON, what
// they never show, position windowing and rounding, revoke, send and
// one-click unsubscribe.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Link = Rec & { url: string; state: string; kind: string };

let t: TestApp;
let owner: H;
let dispatcher: H;
let driverUser: H;
let customerId: string;
let pickupFacility: string;
let deliveryFacility: string;
let n = 0;

beforeAll(async () => {
  t = await testApp({ EMAIL_PROVIDER: "log", EMAIL_FROM: "dispatch@olliefms.example" });
  await createUser(t, { username: "tr-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "tr-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "tr-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "tr-owner")).headers;
  dispatcher = (await accessTokenFor(t, "tr-dispatcher")).headers;
  driverUser = (await accessTokenFor(t, "tr-driver")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Broker Co" }), 201)).id;
  const place = async (name: string, lat: number, lng: number) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city: name.split(" ")[0], state: "TN" },
          lat,
          lng,
          timezone: "America/Chicago",
        }),
        201,
      )
    ).id;
  pickupFacility = await place("Memphis DC", 35.1, -90.0);
  deliveryFacility = await place("Nashville DC", 36.16, -86.78);
  const [driverPrincipal] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, "tr-driver"));
  void driverPrincipal;
});
afterAll(async () => {
  await t?.stop();
});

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
const pathOf = (url: string) => new URL(url).pathname;
const tokenOf = (url: string) => pathOf(url).split("/").at(-1) as string;

async function newLoad(extra: Record<string, unknown> = {}) {
  n += 1;
  return ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      loadNumber: `TR-${n}`,
      customerRef: `PO-${n}`,
      notes: "office secret note",
      specialInstructions: "gate code 4455",
      stops: [
        { type: "pickup", facilityId: pickupFacility, appointmentStart: "2026-12-01T08:00" },
        { type: "delivery", facilityId: deliveryFacility, appointmentStart: "2026-12-01T09:00" },
      ],
      rateItems: [{ type: "linehaul", amount: 9876.54 }],
      ...extra,
    }),
    201,
  );
}

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

describe("tracking links", () => {
  it("copies the customer's defaults and contacts onto a new load", async () => {
    const other = (await ok(send(owner, "POST", "/v1/customers", { name: "Quiet Co" }), 201)).id;
    expect(await ok(send(owner, "GET", `/v1/customers/${other}/tracking`))).toEqual({
      share: false,
      precise: false,
      contacts: [],
    });
    await ok(send(owner, "PATCH", `/v1/customers/${customerId}/tracking`, { share: true }));
    const contact = await ok(
      send(owner, "POST", `/v1/customers/${customerId}/tracking/contacts`, {
        kind: "email",
        label: "Broker desk",
        email: "Desk@Broker.example",
      }),
      201,
    );
    expect(contact).toMatchObject({ kind: "email", email: "desk@broker.example" });
    await refused(
      send(owner, "POST", `/v1/customers/${customerId}/tracking/contacts`, { kind: "email", label: "x" }),
      400,
      "validation",
    );
    const load = await newLoad();
    const tracking = await ok(send(dispatcher, "GET", `/v1/loads/${load.id}/tracking`));
    expect(tracking).toMatchObject({ enabled: true, precise: false });
    const links = tracking.links as Link[];
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      kind: "email",
      label: "Broker desk",
      state: "active",
      fromContact: contact.id,
    });
    expect(links[0]?.url).toMatch(/\/track\/olltr_[A-Za-z0-9_-]{43}$/);
    // Archived: not copied onto loads made after.
    await ok(send(owner, "DELETE", `/v1/customers/${customerId}/tracking/contacts/${contact.id}`), 204);
    const later = await newLoad();
    expect((await ok(send(owner, "GET", `/v1/loads/${later.id}/tracking`))).links).toEqual([]);
    await ok(send(owner, "PATCH", `/v1/customers/${customerId}/tracking`, { share: false }));
    // A driver reads no load's tracking.
    await refused(send(driverUser, "GET", `/v1/loads/${load.id}/tracking`), 403, "insufficient_scope");
  });

  it("pauses while tracking is off, shows only an allow-list, and positions only under way", async () => {
    const load = await newLoad();
    const link = (await ok(
      send(dispatcher, "POST", `/v1/loads/${load.id}/tracking/links`, { kind: "link", label: "Portal" }),
      201,
    )) as Link;
    expect(link.state).toBe("paused");
    const json = `/v1/tracking/${tokenOf(link.url)}`;
    const paused = await ok(send({}, "GET", json));
    expect(paused).toMatchObject({ version: "tracking.v1", state: "paused" });
    expect(paused).not.toHaveProperty("load");
    await refused(send({}, "GET", "/v1/tracking/olltr_nope"), 404, "not-found");
    await refused(send({}, "GET", `/v1/tracking/olltr_${"A".repeat(43)}`), 404, "not-found");

    await ok(send(dispatcher, "PATCH", `/v1/loads/${load.id}/tracking`, { enabled: true }));
    const booked = await ok(send({}, "GET", json));
    expect(booked).toMatchObject({
      state: "active",
      status: "booked",
      load: { number: load.loadNumber, customerRef: load.customerRef },
      position: null,
    });
    expect((booked.stops as Rec[]).map((s) => s.name)).toEqual(["Memphis DC", "Nashville DC"]);

    // Dispatch a truck and report a point.
    n += 1;
    const driver = await ok(send(owner, "POST", "/v1/drivers", { name: "Dana Driverson" }), 201);
    const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `UNIT-${n}` }), 201);
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [driver.id] }));
    const trip = await ok(
      send(dispatcher, "POST", "/v1/trips", {
        truckId: truck.id,
        stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
      }),
      201,
    );
    await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    await t.db
      .update(tripTable)
      .set({ dispatchedAt: minutesAgo(60) })
      .where(eq(tripTable.id, trip.id));
    const device = await enrol(t, owner, { truckId: truck.id, name: `Tablet ${n}` });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    await ok(
      send(headers, "POST", "/v1/positions", {
        positions: [{ recordedAt: minutesAgo(5).toISOString(), lat: 35.71234, lng: -88.45678 }],
      }),
    );
    const moving = await ok(send({}, "GET", json));
    expect(moving).toMatchObject({
      status: "dispatched",
      position: { lat: 35.71, lng: -88.46, precise: false, near: "Lexington, TN" },
    });
    await ok(send(dispatcher, "PATCH", `/v1/loads/${load.id}/tracking`, { precise: true }));
    expect((await ok(send({}, "GET", json))).position).toMatchObject({
      lat: 35.71234,
      lng: -88.45678,
      precise: true,
      near: "Lexington, TN",
    });

    // In the company's colors, by a stylesheet the page's own policy lets in.
    const drawn = async (
      brand: Record<string, string | null>,
      paths = [pathOf(link.url), `${pathOf(link.url)}/updates`, `${pathOf(link.url)}/confirm/none`],
    ) => {
      await ok(send(owner, "PATCH", "/v1/system/brand", brand));
      for (const path of paths) {
        const res = await send({}, "GET", path);
        const sheet = /<style>([^<]*)<\/style>/.exec(await res.text())?.[1] as string;
        const hash = createHash("sha256").update(sheet).digest("base64");
        expect(res.headers.get("content-security-policy")).toContain(`style-src 'sha256-${hash}'`);
        const accent = brand.mainColor ? paletteOf(brand.mainColor).light.button : "#1f5fbf";
        expect(sheet).toContain(`--accent:${accent}`);
      }
    };
    await drawn({ mainColor: "#ffc20e" });
    await drawn({ mainColor: null });

    // Never the driver, the truck, the rate, notes or instructions.
    const page = await send({}, "GET", pathOf(link.url));
    expect(page.status).toBe(200);
    const htmlBody = await page.text();
    for (const body of [JSON.stringify(await ok(send({}, "GET", json))), htmlBody]) {
      for (const secret of ["Dana", "UNIT-", "9876", "office secret", "gate code", trip.tripNumber as string])
        expect(body).not.toContain(secret);
    }
    expect(htmlBody).toContain("Memphis DC");
    expect(htmlBody).toContain("Near Lexington, TN");
    expect(htmlBody).not.toMatch(/<script/i);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("x-robots-tag")).toContain("noindex");

    // Revoked: gone for good.
    const revoked = (await ok(
      send(dispatcher, "DELETE", `/v1/loads/${load.id}/tracking/links/${link.id}`),
    )) as Link;
    expect(revoked.state).toBe("revoked");
    await refused(send({}, "GET", json), 410, "link-gone");
    expect((await send({}, "GET", pathOf(link.url))).status).toBe(410);
    await drawn({ mainColor: "#ffc20e" }, [pathOf(link.url)]);
    await drawn({ mainColor: null }, [pathOf(link.url)]);
  });

  it("expires every link when the load is cancelled", async () => {
    const load = await newLoad();
    await ok(send(dispatcher, "PATCH", `/v1/loads/${load.id}/tracking`, { enabled: true }));
    const link = (await ok(
      send(dispatcher, "POST", `/v1/loads/${load.id}/tracking/links`, { kind: "link", label: "Portal" }),
      201,
    )) as Link;
    await ok(send(owner, "PUT", `/v1/loads/${load.id}/cancellation`, { reason: "customer_cancelled" }));
    expect(((await ok(send(owner, "GET", `/v1/loads/${load.id}/tracking`))).links as Link[])[0]?.state).toBe(
      "expired",
    );
    await refused(send({}, "GET", `/v1/tracking/${tokenOf(link.url)}`), 410, "link-gone");
  });

  it("emails a link with one-click unsubscribe, and sends no more once unsubscribed", async () => {
    const load = await newLoad();
    const link = (await ok(
      send(dispatcher, "POST", `/v1/loads/${load.id}/tracking/links`, {
        kind: "email",
        label: "Ops",
        email: "ops@broker.example",
      }),
      201,
    )) as Link;
    const sendPath = `/v1/loads/${load.id}/tracking/links/${link.id}/send`;
    await refused(send(dispatcher, "POST", sendPath), 409, "link-inactive");
    await ok(send(dispatcher, "PATCH", `/v1/loads/${load.id}/tracking`, { enabled: true }));
    const queued = await ok(send(dispatcher, "POST", sendPath), 202);
    expect(queued).toMatchObject({ purpose: "tracking.link", to: "ops@broker.example", status: "queued" });
    const [row] = await t.db.select().from(emailMessage).where(eq(emailMessage.id, queued.id));
    expect(row?.headers).toMatchObject({
      "List-Unsubscribe": `<${link.url}/unsubscribe>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    expect(row?.bodyText).toContain(link.url);
    expect(row?.relatedKind).toBe("load");
    const portal = (await ok(
      send(dispatcher, "POST", `/v1/loads/${load.id}/tracking/links`, { kind: "link", label: "Portal" }),
      201,
    )) as Link;
    await refused(
      send(dispatcher, "POST", `/v1/loads/${load.id}/tracking/links/${portal.id}/send`),
      409,
      "link-not-email",
    );

    const form = await send({}, "GET", `${pathOf(link.url)}/unsubscribe`);
    expect(await form.text()).toContain('method="post"');
    const done = await t.app.request(`${pathOf(link.url)}/unsubscribe`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    expect(done.status).toBe(200);
    const after = ((await ok(send(owner, "GET", `/v1/loads/${load.id}/tracking`))).links as Link[]).find(
      (l) => l.id === link.id,
    );
    expect(after?.unsubscribedAt).not.toBeNull();
    expect(after?.lastSentAt).not.toBeNull();
    await refused(send(dispatcher, "POST", sendPath), 409, "link-unsubscribed");
  });
});
