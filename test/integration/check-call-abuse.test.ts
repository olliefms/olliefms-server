import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RateLimiter } from "../../src/core/http/limiter.js";
import type { CheckCallStatus } from "../../src/db/schema/checkCall.js";
import { checkCall, job, principal } from "../../src/db/schema/index.js";
import { FANOUT_JOB } from "../../src/notifications/raise.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// A burst larger than a few reports from one principal. The bound itself is
// not pinned: every one of these must not be stored, and the office must not
// get one notification job per report.
const BURST = 10;

const PASSWORD = "placeholder-not-a-secret";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type StopRec = { id: string; [k: string]: unknown };

let t: TestApp;
let owner: H;
let dispatcher: H;
let customerId: string;
let pickupFacility: string;
let deliveryFacility: string;
let n = 0;

beforeAll(async () => {
  // The per-network limiter is on, as it is when RATE_LIMIT is left unset.
  // Check-call creation is not one of its routes.
  t = await testApp({}, { limiter: new RateLimiter() });
  await createUser(t, { username: "cc-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "cc-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "cc-owner")).headers;
  dispatcher = (await accessTokenFor(t, "cc-dispatcher")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Shipper Co" }), 201)).id;
  const place = async (name: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city: "Memphis", state: "TN" },
          lat: 35.1,
          lng: -90.0,
          timezone: "America/Chicago",
        }),
        201,
      )
    ).id;
  pickupFacility = await place("Memphis DC");
  deliveryFacility = await place("Nashville DC");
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

const stopsOf = (r: Rec) => r.stops as StopRec[];

function report(status: CheckCallStatus, i: number, withEta: boolean) {
  const body: Record<string, unknown> = {
    status,
    notes: `${status} report ${i}`,
  };
  if (status === "delayed") body.delayReason = "traffic";
  if (withEta) body.eta = new Date(Date.now() + 3 * 3_600_000 + i * 60_000).toISOString();
  return body;
}

async function driverAccount(username: string) {
  await createUser(t, { username, password: PASSWORD, roles: ["driver"] });
  const [row] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, username));
  if (!row) throw new Error(`no principal for ${username}`);
  const profile = await ok(send(owner, "POST", "/v1/drivers", { name: username, principalId: row.id }), 201);
  return { headers: (await accessTokenFor(t, username)).headers, driverId: profile.id };
}

async function dispatchedTrip(driverId: string) {
  n += 1;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `CC-${n}` }), 201);
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [driverId] }));
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: pickupFacility, appointmentStart: "2026-12-01T08:00" },
        { type: "delivery", facilityId: deliveryFacility, appointmentStart: "2026-12-01T18:00" },
      ],
      rateItems: [{ type: "linehaul", amount: 1000 }],
    }),
    201,
  );
  const created = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId: truck.id,
      stops: stopsOf(load).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  await ok(send(dispatcher, "PUT", `/v1/trips/${created.id}/dispatch`));
  const trip = await ok(send(dispatcher, "GET", `/v1/trips/${created.id}`));
  return { trip, truck };
}

type FanoutPayload = { type?: string; data?: { tripId?: string } };

async function fanouts(tripId: string, typePrefix: string) {
  const rows = await t.db.select({ payload: job.payload }).from(job).where(eq(job.kind, FANOUT_JOB));
  return rows.filter((row) => {
    const payload = row.payload as FanoutPayload;
    return payload.data?.tripId === tripId && (payload.type?.startsWith(typePrefix) ?? false);
  }).length;
}

// Posts a burst with no Idempotency-Key. Each body differs, so a replay of one
// identical request is not what is being limited.
async function burst(headers: H, tripId: string, status: CheckCallStatus, withEta: boolean) {
  const responses: Response[] = [];
  for (let i = 0; i < BURST; i++) {
    responses.push(
      await send(headers, "POST", `/v1/trips/${tripId}/check-calls`, report(status, i, withEta)),
    );
  }
  const codes: number[] = [];
  for (const response of responses) {
    const detail = response.status >= 500 ? await response.clone().text() : "";
    expect(response.status, detail).toBeLessThan(500);
    codes.push(response.status);
  }
  const created = codes.filter((code) => code === 201).length;
  const stored = await t.db
    .select({ id: checkCall.id })
    .from(checkCall)
    .where(and(eq(checkCall.tripId, tripId), eq(checkCall.status, status)));
  const alerts = status === "delayed" || status === "issue";
  const office = await fanouts(tripId, "check_call.");
  const runningLate = await fanouts(tripId, "stop.running_late");
  // A refusal must not leave the row it rejected. A burst must not store every
  // report, and a delayed or issue burst must raise one office job, not one per report.
  expect.soft(stored.length, `${status} eta=${withEta} office=${office}`).toBe(created);
  expect.soft(created, `${status} eta=${withEta} office=${office} late=${runningLate}`).toBeLessThan(BURST);
  if (alerts) expect.soft(office, `${status} eta=${withEta}`).toBe(created > 0 ? 1 : 0);
  else expect.soft(office, `${status} eta=${withEta}`).toBe(0);
  expect.soft(runningLate, `${status} eta=${withEta}`).toBeLessThanOrEqual(1);
  return { created, first: codes[0] ?? 0 };
}

describe("check call bursts", () => {
  it("does not let a driver store every repeated report or raise one office job per report", async () => {
    const alerting: string[] = [];
    const cases: Array<{ status: CheckCallStatus; withEta: boolean }> = [
      { status: "issue", withEta: true },
      { status: "issue", withEta: false },
      { status: "delayed", withEta: true },
      { status: "delayed", withEta: false },
      { status: "en_route", withEta: true },
      { status: "at_stop", withEta: true },
      { status: "other", withEta: true },
      { status: "other", withEta: false },
    ];
    // A driver can be on one dispatched trip at a time, so each case has its own driver.
    for (const spec of cases) {
      const driver = await driverAccount(`cc-driver-${spec.status}-${spec.withEta ? "eta" : "plain"}`);
      const { trip } = await dispatchedTrip(driver.driverId);
      const result = await burst(driver.headers, trip.id, spec.status, spec.withEta);
      expect.soft(result.first, `${spec.status} eta=${spec.withEta}`).toBe(201);
      if ((spec.status === "issue" || spec.status === "delayed") && result.created > 0)
        alerting.push(trip.id);
    }
    // Coalescing one trip must not drop another trip's office alert.
    for (const tripId of alerting) expect.soft(await fanouts(tripId, "check_call.")).toBe(1);
  }, 180_000);

  it("does not let a truck device on the trip do that either", async () => {
    const driver = await driverAccount("cc-device-driver");
    const { trip, truck } = await dispatchedTrip(driver.driverId);
    const enrolled = await enrol(t, owner, { truckId: truck.id, name: "Cab tablet" });
    const device = await unlock(t.app, enrolled.device.id, enrolled.secret);
    const result = await burst(device.headers, trip.id, "issue", true);
    expect(result.first).toBe(201);
    expect(await fanouts(trip.id, "check_call.")).toBe(1);
  }, 120_000);

  it("does not let a dispatcher repeat issue reports with an ETA on a dispatched trip", async () => {
    const driver = await driverAccount("cc-disp-driver");
    const { trip } = await dispatchedTrip(driver.driverId);
    const result = await burst(dispatcher, trip.id, "issue", true);
    expect(result.first).toBe(201);
    expect(await fanouts(trip.id, "check_call.")).toBe(1);
  }, 120_000);

  it("accepts only one of two overlapping ETA reports from the same driver", async () => {
    const driver = await driverAccount("cc-overlap");
    const { trip } = await dispatchedTrip(driver.driverId);
    const path = `/v1/trips/${trip.id}/check-calls`;
    const [first, second] = await Promise.all([
      send(driver.headers, "POST", path, report("issue", 0, true)),
      send(driver.headers, "POST", path, report("issue", 1, true)),
    ]);
    expect(first.status).toBeLessThan(500);
    expect(second.status).toBeLessThan(500);
    const created = [first, second].filter((response) => response.status === 201).length;
    expect(created).toBe(1);
    const stored = await t.db
      .select({ id: checkCall.id })
      .from(checkCall)
      .where(eq(checkCall.tripId, trip.id));
    expect(stored).toHaveLength(1);
    expect(await fanouts(trip.id, "check_call.")).toBe(1);
  }, 60_000);
});
