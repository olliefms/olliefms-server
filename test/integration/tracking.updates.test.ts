import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  emailMessage,
  trackingLink,
  trackingUpdate,
  trackingWebhookDelivery,
  trip as tripTable,
} from "../../src/db/schema/index.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { tickTenant } from "../../src/tracking/updates.js";
import { deliverTrackingWebhook, trackingWebhookHandler } from "../../src/tracking/webhooks.js";
import type { WebhookResponse, WebhookSender } from "../../src/webhooks/send.js";
import { verify } from "../../src/webhooks/sign.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { unzipped } from "../helpers/archive.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Pushed tracking updates (R26, decisions B12 to B16): the journal follower,
// customer webhooks (signed, SSRF-checked, retried, turned off), batched email
// updates that stop on unsubscribe, and position intervals.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const HOOK_URL = "https://93.184.215.14/hooks/tracking";
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Sent = { target: { url: URL }; headers: Record<string, string>; body: string };

let t: TestApp;
let owner: H;
let dispatcher: H;
let customerId: string;
let pickupFacility: string;
let deliveryFacility: string;
let runner: JobRunner;
let n = 0;
let clock = Date.now();

const hooked: Sent[] = [];
let hookAnswer: WebhookResponse | Error = { status: 200, snippet: "ok", latencyMs: 3 };
const fakeHook: WebhookSender = async (target, headers, body) => {
  hooked.push({ target, headers, body });
  if (hookAnswer instanceof Error) throw hookAnswer;
  return hookAnswer;
};
// Actual times are real: never in the future, whatever the tick clock says.
const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const quiet = { log() {}, warn() {}, error() {} };
const deps = () => ({ config: t.config });
const tick = async (advanceMinutes = 0) => {
  clock += advanceMinutes * 60_000;
  await tickTenant(t.db, deps(), new Date(clock));
};
const drain = async () => {
  while (await runner.runOnce()) {}
};

beforeAll(async () => {
  t = await testApp({ EMAIL_PROVIDER: "log", EMAIL_FROM: "dispatch@olliefms.example" });
  runner = createJobRunner({
    db: t.db,
    log: quiet,
    handlers: [trackingWebhookHandler(t.db, { config: t.config, send: fakeHook })],
  });
  await createUser(t, { username: "tu-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "tu-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "tu-owner")).headers;
  dispatcher = (await accessTokenFor(t, "tu-dispatcher")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Broker Co" }), 201)).id;
  const place = async (name: string, city: string, lat: number, lng: number) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city, state: "TN" },
          lat,
          lng,
          timezone: "America/Chicago",
        }),
        201,
      )
    ).id;
  pickupFacility = await place("Memphis DC", "Memphis", 35.1, -90.0);
  deliveryFacility = await place("Nashville DC", "Nashville", 36.16, -86.78);
  // The first pass starts the cursor at the journal's head: no history.
  await tick();
});
afterAll(async () => {
  await t?.stop();
});
beforeEach(() => {
  hooked.length = 0;
  hookAnswer = { status: 200, snippet: "ok", latencyMs: 3 };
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

// A load with tracking on, on a dispatched trip.
async function underWay(customer = customerId) {
  n += 1;
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId: customer,
      loadNumber: `TU-${n}`,
      customerRef: `PO-${n}`,
      stops: [
        { type: "pickup", facilityId: pickupFacility, appointmentStart: "2026-12-01T08:00" },
        { type: "delivery", facilityId: deliveryFacility, appointmentStart: "2026-12-01T09:00" },
      ],
    }),
    201,
  );
  await ok(send(dispatcher, "PATCH", `/v1/loads/${load.id}/tracking`, { enabled: true }));
  const driver = await ok(send(owner, "POST", "/v1/drivers", { name: `Driver ${n}` }), 201);
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `TU-UNIT-${n}` }), 201);
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [driver.id] }));
  const trip = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId: truck.id,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  const dispatched = await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
  // Dispatched an hour ago, so a point reported just now is under way.
  await t.db
    .update(tripTable)
    .set({ dispatchedAt: new Date(Date.now() - 3_600_000) })
    .where(eq(tripTable.id, trip.id));
  return { load, trip: dispatched, stops: dispatched.stops as Rec[], truck };
}

const stopTimes = (tripId: string, stopId: string, body: Record<string, unknown>) =>
  ok(send(dispatcher, "PATCH", `/v1/trips/${tripId}/stops/${stopId}`, body));

const updatesOf = async (loadId: string) =>
  (await t.db.select().from(trackingUpdate).where(eq(trackingUpdate.loadId, loadId))).map((u) => u.type);

describe("tracking updates", () => {
  it("follows the journal into updates, only for loads with tracking on", async () => {
    const { load, trip, stops } = await underWay();
    const quiet = await underWay();
    await ok(send(dispatcher, "PATCH", `/v1/loads/${quiet.load.id}/tracking`, { enabled: false }));
    await tick();
    expect(await updatesOf(load.id)).toEqual(["dispatched"]);
    await stopTimes(trip.id, stops[0]?.id as string, {
      actualArrival: ago(30),
    });
    await stopTimes(trip.id, stops[0]?.id as string, {
      actualDeparture: ago(10),
    });
    await ok(
      send(dispatcher, "POST", `/v1/trips/${trip.id}/check-calls`, {
        status: "delayed",
        delayReason: "traffic",
      }),
      201,
    );
    await tick();
    expect(await updatesOf(load.id)).toEqual(["dispatched", "arrived", "departed", "check_call"]);
    // A second pass finds nothing new.
    await tick();
    expect(await updatesOf(load.id)).toHaveLength(4);
    expect(await updatesOf(quiet.load.id)).toEqual([]);
  });
});

describe("tracking webhooks", () => {
  it("is managed by the office, and its secret shown only on create and rotate", async () => {
    const base = `/v1/customers/${customerId}/tracking/webhooks`;
    await refused(send(owner, "POST", base, { url: "https://10.0.0.1/x" }), 400, "validation");
    await refused(send(owner, "POST", base, { url: "http://93.184.215.14/x" }), 400, "validation");
    await refused(
      send({ ...owner, "Idempotency-Key": "k1" }, "POST", base, { url: HOOK_URL }),
      400,
      "validation",
    );
    const hook = await ok(send(owner, "POST", base, { url: HOOK_URL, description: "Broker TMS" }), 201);
    expect(hook).toMatchObject({ url: HOOK_URL, status: "active", positionMinutes: null, types: null });
    expect(hook.secret).toMatch(/^whsec_/);
    const listed = (await ok(send(dispatcher, "GET", base))) as unknown as { items: Rec[] };
    expect(listed.items.map((h) => h.id)).toContain(hook.id);
    expect(JSON.stringify(listed)).not.toContain(hook.secret as string);
    const patched = await ok(
      send(owner, "PATCH", `${base}/${hook.id}`, { types: ["delivered"], positionMinutes: null }),
    );
    expect(patched).toMatchObject({ types: ["delivered"], positionMinutes: null });
    expect(patched).not.toHaveProperty("secret");
    const rotated = await ok(send(owner, "POST", `${base}/${hook.id}/rotate-secret`));
    expect(rotated.secret).toMatch(/^whsec_/);
    expect(rotated.secret).not.toBe(hook.secret);
    await ok(send(owner, "DELETE", `${base}/${hook.id}`), 204);
    await refused(send(owner, "PATCH", `${base}/${hook.id}`, { description: "x" }), 404, "not-found");
  });

  it("delivers signed updates with a link, retries, and turns off on 410", async () => {
    const other = (await ok(send(owner, "POST", "/v1/customers", { name: "Hooked Co" }), 201)).id;
    const base = `/v1/customers/${other}/tracking/webhooks`;
    const hook = await ok(send(owner, "POST", base, { url: HOOK_URL, positionMinutes: null }), 201);
    const { load, trip, stops } = await underWay(other);
    await tick();
    await drain();
    expect(hooked).toHaveLength(1);
    const one = hooked[0] as Sent;
    expect(one.target.url.href).toBe(HOOK_URL);
    const body = JSON.parse(one.body) as Record<string, unknown>;
    expect(body).toMatchObject({
      type: "tracking.dispatched",
      version: 1,
      load: { version: "tracking.v1", state: "active", load: { number: load.loadNumber } },
    });
    expect(body.link).toMatch(/\/track\/olltr_/);
    const id = one.headers["webhook-id"] as string;
    expect(id).toBe(body.id);
    const ts = Number(one.headers["webhook-timestamp"]);
    expect(verify(hook.secret as string, id, ts, one.body, one.headers["webhook-signature"] as string)).toBe(
      true,
    );
    // Never the driver, the truck or the rate.
    expect(one.body).not.toContain("Driver ");
    expect(one.body).not.toContain("TU-UNIT");
    // Nothing happened: nothing sent, however long it is.
    const before = clock;
    await tick(11);
    await tick(61);
    await drain();
    expect(hooked).toHaveLength(1);
    // Back, so later points stay inside the two-hour window.
    clock = before;
    // The webhook's link is one link of kind link on the load, kept.
    const links = (await ok(send(owner, "GET", `/v1/loads/${load.id}/tracking`))).links as Rec[];
    expect(links.filter((l) => l.kind === "link")).toHaveLength(1);

    // A failure is retried; the log shows it.
    hookAnswer = { status: 503, snippet: "busy", latencyMs: 2 };
    await stopTimes(trip.id, stops[0]?.id as string, {
      actualArrival: ago(5),
    });
    await tick();
    await drain();
    expect(hooked.at(-1)?.body).toContain("tracking.arrived");
    const [pending] = await t.db
      .select()
      .from(trackingWebhookDelivery)
      .where(
        and(eq(trackingWebhookDelivery.webhookId, hook.id), eq(trackingWebhookDelivery.type, "arrived")),
      );
    expect(pending).toMatchObject({ status: "pending", attempts: 1, lastStatusCode: 503 });
    hookAnswer = { status: 204, snippet: "", latencyMs: 2 };
    expect(
      await deliverTrackingWebhook(t.db, { config: t.config, send: fakeHook }, pending?.id as string, 2),
    ).toBe("succeeded");
    const log = (await ok(send(dispatcher, "GET", `${base}/${hook.id}/deliveries`))) as unknown as {
      items: Rec[];
    };
    expect(log.items.map((d) => [d.type, d.status])).toEqual(
      expect.arrayContaining([
        ["dispatched", "succeeded"],
        ["arrived", "succeeded"],
      ]),
    );
    await expectPages(t.app, dispatcher, `${base}/${hook.id}/deliveries`);

    // Tracking off: what is still queued is skipped, not sent.
    await stopTimes(trip.id, stops[0]?.id as string, {
      actualDeparture: ago(1),
    });
    await tick();
    await ok(send(dispatcher, "PATCH", `/v1/loads/${load.id}/tracking`, { enabled: false }));
    hooked.length = 0;
    await drain();
    expect(hooked).toHaveLength(0);
    await ok(send(dispatcher, "PATCH", `/v1/loads/${load.id}/tracking`, { enabled: true }));

    // 410 Gone turns the webhook off at once.
    hookAnswer = { status: 410, snippet: "gone", latencyMs: 2 };
    await ok(send(dispatcher, "POST", `/v1/trips/${trip.id}/check-calls`, { status: "en_route" }), 201);
    await tick();
    await drain();
    const off = (await ok(send(owner, "GET", base))) as unknown as { items: Rec[] };
    expect(off.items[0]).toMatchObject({ status: "disabled" });
    expect(off.items[0]?.disabledReason).toContain("410");
    // On again.
    expect(await ok(send(owner, "PATCH", `${base}/${hook.id}`, { enabled: true }))).toMatchObject({
      status: "active",
      failedInRow: 0,
    });
  });

  it("caps a customer's webhooks", async () => {
    const other = (await ok(send(owner, "POST", "/v1/customers", { name: "Many Co" }), 201)).id;
    const base = `/v1/customers/${other}/tracking/webhooks`;
    for (let i = 0; i < 5; i++) await ok(send(owner, "POST", base, { url: `${HOOK_URL}/${i}` }), 201);
    await refused(send(owner, "POST", base, { url: HOOK_URL }), 409, "too-many-webhooks");
  });
});

describe("tracking email updates", () => {
  it("batches updates at most every ten minutes, honours its choices, and stops on unsubscribe", async () => {
    const other = (await ok(send(owner, "POST", "/v1/customers", { name: "Mail Co" }), 201)).id;
    const { load, trip, stops } = await underWay(other);
    await tick();
    const link = await ok(
      send(dispatcher, "POST", `/v1/loads/${load.id}/tracking/links`, {
        kind: "email",
        label: "Desk",
        email: "desk@mail.example",
      }),
      201,
    );
    const mail = async () =>
      t.db
        .select()
        .from(emailMessage)
        .where(and(eq(emailMessage.relatedId, load.id), eq(emailMessage.purpose, "tracking.update")));
    await tick(11);
    // Made before the link: dispatched is not sent to it.
    expect(await mail()).toHaveLength(0);

    await stopTimes(trip.id, stops[0]?.id as string, {
      actualArrival: ago(5),
    });
    await tick();
    let sent = await mail();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toBe(`Load ${load.loadNumber} (ref ${load.customerRef}) arrived at Memphis, TN`);
    expect(sent[0]?.toAddress).toBe("desk@mail.example");
    expect(sent[0]?.headers).toMatchObject({ "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
    expect(sent[0]?.bodyText).toContain(link.url as string);

    // Two more within ten minutes: one message, later.
    await stopTimes(trip.id, stops[0]?.id as string, {
      actualDeparture: ago(1),
    });
    await ok(send(dispatcher, "POST", `/v1/trips/${trip.id}/check-calls`, { status: "en_route" }), 201);
    await tick(1);
    expect(await mail()).toHaveLength(1);
    await tick(10);
    sent = await mail();
    expect(sent).toHaveLength(2);
    expect(sent.map((m) => m.subject)).toContain(
      `Load ${load.loadNumber} (ref ${load.customerRef}): 2 updates`,
    );

    // Only delivered, from now on.
    await refused(
      send(dispatcher, "PATCH", `/v1/loads/${load.id}/tracking/links/${link.id}`, { positionMinutes: 60 }),
      400,
      "validation",
    );
    expect(
      await ok(
        send(dispatcher, "PATCH", `/v1/loads/${load.id}/tracking/links/${link.id}`, {
          updateTypes: ["delivered"],
        }),
      ),
    ).toMatchObject({ updateTypes: ["delivered"] });
    await ok(send(dispatcher, "POST", `/v1/trips/${trip.id}/check-calls`, { status: "en_route" }), 201);
    await tick(11);
    expect(await mail()).toHaveLength(2);

    // Unsubscribed: nothing more, even delivery.
    const path = new URL(link.url as string).pathname;
    const done = await t.app.request(`${path}/unsubscribe`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    expect(done.status).toBe(200);
    await stopTimes(trip.id, stops[1]?.id as string, {
      actualArrival: ago(0.1),
    });
    await stopTimes(trip.id, stops[1]?.id as string, {
      actualDeparture: ago(0.05),
    });
    await tick(11);
    expect(await updatesOf(load.id)).toContain("delivered");
    expect(await mail()).toHaveLength(2);
    const [row] = await t.db.select().from(trackingLink).where(eq(trackingLink.id, link.id));
    expect(row?.unsubscribedAt).not.toBeNull();
  });

  it("refuses preferences on a link that is not email", async () => {
    const { load } = await underWay();
    const portal = await ok(
      send(dispatcher, "POST", `/v1/loads/${load.id}/tracking/links`, { kind: "link", label: "Portal" }),
      201,
    );
    await refused(
      send(dispatcher, "PATCH", `/v1/loads/${load.id}/tracking/links/${portal.id}`, {
        updateTypes: ["delivered"],
      }),
      409,
      "link-not-email",
    );
  });
});

describe("tracking positions", () => {
  it("sends a webhook the truck's position at its interval, only when there is a newer point", async () => {
    const other = (await ok(send(owner, "POST", "/v1/customers", { name: "Where Co" }), 201)).id;
    const base = `/v1/customers/${other}/tracking/webhooks`;
    await ok(send(owner, "POST", base, { url: HOOK_URL, positionMinutes: 15, types: ["delivered"] }), 201);
    // Left to its default, a webhook gets no positions.
    await ok(send(owner, "POST", base, { url: `${HOOK_URL}/quiet`, types: ["delivered"] }), 201);
    const { load, truck } = await underWay(other);
    const device = await enrol(t, owner, { truckId: truck.id, name: `Tablet ${n}` });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    const report = (lat: number, lng: number, minutes: number) =>
      ok(send(headers, "POST", "/v1/positions", { positions: [{ recordedAt: ago(minutes), lat, lng }] }));
    const positions = () =>
      hooked.filter((h) => (JSON.parse(h.body) as { type: string }).type === "tracking.position");
    await report(35.71234, -88.45678, 2);
    await tick();
    await drain();
    expect(positions()).toHaveLength(1);
    const body = JSON.parse(positions()[0]?.body as string) as Record<string, unknown>;
    // Rounded unless the load is precise.
    expect(body).toMatchObject({ position: { lat: 35.71, lng: -88.46, precise: false } });
    // Only the type it chose: no tracking.dispatched.
    expect(hooked).toHaveLength(1);
    // Due, but no newer point: nothing.
    await tick(16);
    await drain();
    expect(positions()).toHaveLength(1);
    // A newer point, and due: sent.
    await report(35.8, -88.3, 1);
    await tick(1);
    await drain();
    expect(positions()).toHaveLength(2);
    // Another newer point, not yet due: nothing; then due: sent.
    await report(35.9, -88.2, 0.5);
    await tick(5);
    await drain();
    expect(positions()).toHaveLength(2);
    await tick(11);
    await drain();
    expect(positions()).toHaveLength(3);
    expect(positions().every((h) => !h.target.url.href.endsWith("/quiet"))).toBe(true);
    void load;
  });

  it("emails a position only to a link that asked for one", async () => {
    const other = (await ok(send(owner, "POST", "/v1/customers", { name: "Where Mail Co" }), 201)).id;
    const { load, truck } = await underWay(other);
    await tick();
    const link = await ok(
      send(dispatcher, "POST", `/v1/loads/${load.id}/tracking/links`, {
        kind: "email",
        label: "Desk",
        email: "where@mail.example",
      }),
      201,
    );
    const device = await enrol(t, owner, { truckId: truck.id, name: `Tablet ${n}` });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    await ok(
      send(headers, "POST", "/v1/positions", { positions: [{ recordedAt: ago(1), lat: 35.7, lng: -88.4 }] }),
    );
    const mail = () =>
      t.db
        .select()
        .from(emailMessage)
        .where(and(eq(emailMessage.relatedId, load.id), eq(emailMessage.purpose, "tracking.update")));
    await tick(11);
    expect(await mail()).toHaveLength(0);
    await ok(
      send(dispatcher, "PATCH", `/v1/loads/${load.id}/tracking/links/${link.id}`, { positionMinutes: 120 }),
    );
    await tick(11);
    const sent = await mail();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toBe(`Load ${load.loadNumber} (ref ${load.customerRef}): position update`);
    expect(sent[0]?.bodyText).toContain("Last known position: near Lexington, TN (about 35.70, -88.40).");
    // Not again until 120 minutes have passed.
    await tick(11);
    expect(await mail()).toHaveLength(1);
  });
});

// After everything above: real links, webhooks, deliveries and emails.
describe("the company's export", () => {
  it("holds what was sent, and nothing that opens a page or signs a webhook", async () => {
    const [sent] = await t.db.select().from(trackingWebhookDelivery).limit(1);
    const [link] = await t.db.select().from(trackingLink).limit(1);
    expect(JSON.stringify(sent?.body)).toContain("/track/olltr_");
    const text = await unzipped(await send(owner, "GET", "/v1/export/records"));
    expect(text).toContain(String(sent?.id));
    expect(text).toContain(String(link?.id));
    expect(text).toContain("https://93.184.215.14");
    expect(text).not.toContain("/hooks/");
    expect(text).not.toContain("/track/");
    expect(text).not.toMatch(/olltr_|whsec_|olldv_|ollds_/);
  });
});
