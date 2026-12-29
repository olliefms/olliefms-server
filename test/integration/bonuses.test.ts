import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scanBonuses } from "../../src/bonuses/scan.js";
import { DriverBonuses, ProgramOut } from "../../src/bonuses/schemas.js";
import {
  bonusProgramVersion,
  document,
  driver as driverTable,
  job,
  principal,
  tripStop,
  trip as tripTable,
} from "../../src/db/schema/index.js";
import { midnight } from "../../src/fleet/days.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Driver bonuses (docs/design/bonuses.md): programs, scores from the records,
// the office's decisions and the pay they make.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const ZONE = "America/Chicago";
const HOUR = 3_600_000;
type H = Record<string, string>;
// biome-ignore lint/suspicious/noExplicitAny: answers are read as they come
type Rec = { id: string; [k: string]: any };

let t: TestApp;
let owner: H;
let dispatcher: H;
let safety: H;
let driverH: H;
let customerId: string;
let terminalId: string;
let yard: string;
let n = 0;

const today = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE }).format(new Date());
// The first day of the month so many months from this one.
const month = (off: number) =>
  new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 + off, 1))
    .toISOString()
    .slice(0, 10);
const lastOf = (off: number) => new Date(Date.parse(month(off + 1)) - 24 * HOUR).toISOString().slice(0, 10);
const inMonth = (off: number, dayOfMonth: number) =>
  new Date(Date.parse(month(off)) + (dayOfMonth - 1) * 24 * HOUR).toISOString().slice(0, 10);
const LAST = `period:${month(-1)}`;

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
  return status === 204 ? ({ id: "" } as Rec) : ((await r.json()) as Rec);
}
async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  const out = (await r.json()) as Rec;
  expect(out.type).toBe(`${PROBLEM}${slug}`);
  return out;
}

beforeAll(async () => {
  t = await testApp();
  const user = async (role: string) => {
    await createUser(t, { username: `bn-${role}`, password: PASSWORD, roles: [role as "owner"] });
    return (await accessTokenFor(t, `bn-${role}`)).headers;
  };
  owner = await user("owner");
  dispatcher = await user("dispatcher");
  safety = await user("safety");
  driverH = await user("driver");
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Broker" }), 201)).id;
  yard = (
    await ok(
      send(owner, "POST", "/v1/facilities", {
        name: "Yard",
        address: { line1: "1 Main St", city: "Dallas", state: "TX" },
        lat: 32.78,
        lng: -96.8,
        timezone: ZONE,
      }),
      201,
    )
  ).id;
  terminalId = (
    await ok(
      send(owner, "POST", "/v1/terminals", {
        name: "Home",
        timezone: ZONE,
        isDefault: true,
        facilityId: yard,
        payRates: {
          loadedRatePerMile: 0.5,
          deadheadRatePerMile: 0.5,
          extraStopFee: 0,
          detentionRatePerHour: 0,
          freeDwellMinutes: 120,
          lateGraceMinutes: 60,
        },
      }),
      201,
    )
  ).id;
});
afterAll(async () => {
  await t?.stop();
});

const newDriver = (extra: Record<string, unknown> = {}) =>
  ok(
    send(owner, "POST", "/v1/drivers", {
      name: `Driver ${++n}`,
      terminalId,
      hiredOn: "2020-05-05",
      ...extra,
    }),
    201,
  );

// A trip delivered at 14:00 on a day, so many minutes after its appointment.
async function haul(driverId: string, day: string, miles: number, o: { late?: number; open?: boolean } = {}) {
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `BN-${++n}` }), 201);
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: yard, appointmentStart: `${day}T08:00` },
        { type: "delivery", facilityId: yard, appointmentStart: `${day}T14:00` },
      ],
      rateItems: [{ type: "linehaul", amount: 2000 }],
    }),
    201,
  );
  const trip = await ok(
    send(owner, "POST", "/v1/trips", {
      truckId: truck.id,
      driverId,
      loadedMiles: miles,
      deadheadMiles: 0,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  await ok(send(owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
  for (const s of trip.stops as Rec[]) {
    const now = new Date().toISOString();
    await ok(send(owner, "PATCH", `/v1/trips/${trip.id}/stops/${s.id}`, { actualArrival: now }));
    await ok(send(owner, "PATCH", `/v1/trips/${trip.id}/stops/${s.id}`, { actualDeparture: now }));
  }
  if (!o.open) await ok(send(owner, "PUT", `/v1/trips/${trip.id}/completion`));
  const began = new Date(midnight(day, ZONE) + 8 * HOUR);
  const ended = new Date(midnight(day, ZONE) + 14 * HOUR + (o.late ?? 0) * 60_000);
  await t.db
    .update(tripTable)
    .set({
      dispatchedAt: began,
      startedAt: began,
      deliveredAt: ended,
      ...(o.open ? {} : { completedAt: ended }),
    })
    .where(eq(tripTable.id, trip.id));
  for (const [i, s] of (trip.stops as Rec[]).entries())
    await t.db
      .update(tripStop)
      .set({
        actualArrival: i ? ended : began,
        actualDeparture: new Date((i ? ended : began).getTime() + 60_000),
      })
      .where(eq(tripStop.id, s.id));
  return { ...trip, loadId: load.id, delivery: (trip.stops as Rec[])[1]?.id as string, ended };
}

const program = (rules: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ok(
    send(owner, "POST", "/v1/bonus-programs", {
      name: `Program ${++n}`,
      category: "performance",
      period: "month",
      startsOn: month(-2),
      rules,
      ...extra,
    }),
    201,
  );
const review = async (programId: string, h = owner) =>
  (await ok(send(h, "GET", `/v1/bonus-awards/review?programId=${programId}`))) as Rec & { items: Rec[] };
const decide = (decision: string, items: unknown[], h = owner) =>
  send(h, "POST", "/v1/bonus-awards", { decision, items });
const record = (driverId: string, body: Record<string, unknown>) =>
  ok(send(safety, "POST", "/v1/safety-records", { driverId, ...body }), 201);

describe("a bonus from the trips to the pay statement", () => {
  let who: Rec;
  let prog: Rec;
  let late: Awaited<ReturnType<typeof haul>>;
  let award: Rec;

  it("is worked out from the trips, with what counted against it", async () => {
    who = await newDriver();
    await t.db
      .update(driverTable)
      .set({
        principalId: (
          await t.db.select({ id: principal.id }).from(principal).where(eq(principal.username, "bn-driver"))
        )[0]?.id as string,
      })
      .where(eq(driverTable.id, who.id));
    await haul(who.id, inMonth(-1, 5), 1000);
    late = await haul(who.id, inMonth(-1, 9), 1500, { late: 45 });
    // The month before, and this month: another period's.
    await haul(who.id, inMonth(-2, 9), 7000, { late: 300 });
    prog = await program(
      {
        who: { driverIds: [who.id] },
        base: { basis: "per_mile", rate: 0.02 },
        musts: [{ measure: "preventable_accidents", goal: 0 }],
        extras: [
          {
            measure: "on_time_percent",
            basis: "amount",
            steps: [
              { goal: 75, rate: 40 },
              { goal: 100, rate: 90 },
            ],
          },
        ],
      },
      { name: `Program ${++n} bonus` },
    );
    expect(prog).toMatchObject({ status: "running", next: null, rules: { graceMinutes: 15 } });
    const r = await review(prog.id);
    const mine = r.items.find((i) => i.key === LAST) as Rec;
    expect(mine).toMatchObject({ status: "to_review", from: month(-1), to: lastOf(-1), award: null });
    expect(mine.result).toMatchObject({ amount: 90, base: { quantity: 2500, amount: 50 } });
    const onTime = mine.result.measured.find((m: Rec) => m.measure === "on_time_percent");
    // Pickup and delivery of two trips, one delivery late.
    expect(onTime).toMatchObject({ value: 75, good: 3, of: 4 });
    expect(onTime.against).toMatchObject([{ tripId: late.id, stopId: late.delivery, late: 45 }]);
    // Within the load's own grace it isn't late, whatever the program allows.
    const grace = (arrivalGraceMinutes: number | null) =>
      ok(send(owner, "PATCH", `/v1/loads/${late.loadId}`, { arrivalGraceMinutes }));
    await grace(60);
    expect((await review(prog.id)).items.find((i) => i.key === LAST)?.result.amount).toBe(140);
    await grace(null);
  });

  it("leaves out a stop the office excused", async () => {
    const path = `/v1/trips/${late.id}/stops/${late.delivery}/bonus-excuses/on_time`;
    await refused(send(dispatcher, "PUT", path, { reason: "x" }), 403, "insufficient_scope");
    await ok(send(owner, "PUT", path, { reason: "Dock was closed" }));
    const mine = (await review(prog.id)).items.find((i) => i.key === LAST) as Rec;
    expect(mine.result.amount).toBe(140);
    // Sent again with its key, it is answered as the first time.
    const keyed = { ...owner, "idempotency-key": "count-again" };
    await ok(send(keyed, "DELETE", path), 204);
    expect((await review(prog.id)).items.find((i) => i.key === LAST)?.result.amount).toBe(90);
    await ok(send(owner, "PUT", path, { reason: "Dock was closed" }));
    await ok(send(keyed, "DELETE", path), 204);
    expect((await review(prog.id)).items.find((i) => i.key === LAST)?.result.amount).toBe(140);
  });

  it("is shown to the driver, and to no other", async () => {
    const mine = await ok(send(driverH, "GET", `/v1/drivers/${who.id}/bonuses`));
    expect(mine.current).toMatchObject([
      { program: { id: prog.id }, from: month(0), rules: { who: { driverIds: null } } },
    ]);
    expect(mine.waiting.map((w: Rec) => w.key)).toContain(LAST);
    expect(DriverBonuses.parse(mine)).toEqual(mine);
    const other = await newDriver();
    await refused(send(driverH, "GET", `/v1/drivers/${other.id}/bonuses`), 404, "not-found");
    await refused(send(driverH, "GET", "/v1/bonus-programs"), 403, "insufficient_scope");
  });

  it("is approved only at the amount seen, once", async () => {
    const item = { programId: prog.id, driverId: who.id, key: LAST };
    expect(await refused(decide("approved", [{ ...item, seen: 50 }]), 409, "bonus-changed")).toMatchObject({
      changed: [{ item: 0, amount: 140 }],
    });
    await refused(decide("approved", [{ ...item, seen: 140, amount: 200 }]), 400, "validation");
    await refused(decide("approved", [{ ...item, key: `period:${month(0)}`, seen: 0 }]), 400, "validation");
    const out = await ok(decide("approved", [{ ...item, seen: 140 }]));
    award = out.items[0];
    expect(award).toMatchObject({ amount: 140, computed: 140, decision: "approved", settledOn: null });
    await refused(decide("approved", [{ ...item, seen: 140 }]), 409, "bonus-decided");
    expect((await review(prog.id)).items.some((i) => i.key === LAST)).toBe(false);
  });

  it("makes a pay adjustment that changes only through the bonus", async () => {
    const adj = await ok(send(owner, "GET", `/v1/pay-adjustments/${award.adjustmentId}`));
    expect(adj).toMatchObject({ kind: "bonus", amount: 140, occurredOn: lastOf(-1) });
    expect(adj.note).toContain(prog.name);
    await refused(send(owner, "PATCH", `/v1/pay-adjustments/${adj.id}`, { amount: 5 }), 409, "bonus-decided");
    await refused(
      send(owner, "POST", `/v1/pay-adjustments/${adj.id}/void`, { reason: "x" }),
      409,
      "bonus-decided",
    );
    await ok(send(owner, "PATCH", `/v1/pay-adjustments/${adj.id}`, { reference: "Q-1" }));
  });

  it("comes back to be decided when it is undone", async () => {
    const undone = await ok(
      send(owner, "POST", `/v1/bonus-awards/${award.id}/undo`, { reason: "Wrong driver" }),
    );
    expect(undone.undone).toMatchObject({ reason: "Wrong driver" });
    await refused(
      send(owner, "POST", `/v1/bonus-awards/${award.id}/undo`, { reason: "x" }),
      409,
      "bonus-undone",
    );
    expect(await ok(send(owner, "GET", `/v1/pay-adjustments/${award.adjustmentId}`))).toMatchObject({
      voided: { reason: "Wrong driver" },
    });
    award = (
      await ok(
        decide("approved", [
          { programId: prog.id, driverId: who.id, key: LAST, seen: 140, amount: 150, reason: "Rounded up" },
        ]),
      )
    ).items[0];
    expect(award).toMatchObject({ amount: 150, computed: 140, reason: "Rounded up" });
  });

  it("stands when a record changes, until the office says so", async () => {
    const accident = await record(who.id, {
      kind: "accident",
      occurredOn: inMonth(-1, 20),
      finding: "preventable",
    });
    const changed = (await review(prog.id)).items.find((i) => i.key === LAST) as Rec;
    expect(changed).toMatchObject({ status: "changed", result: { amount: 0 }, award: { amount: 150 } });
    await refused(
      send(owner, "POST", `/v1/bonus-awards/${award.id}/keep`, { seen: 140 }),
      409,
      "bonus-changed",
    );
    await ok(send(owner, "POST", `/v1/bonus-awards/${award.id}/keep`, { seen: 0 }));
    expect((await review(prog.id)).items.some((i) => i.key === LAST)).toBe(false);
    await ok(send(safety, "POST", `/v1/safety-records/${accident.id}/void`, { reason: "Another driver" }));
    expect((await review(prog.id)).items.find((i) => i.key === LAST)).toMatchObject({ status: "changed" });
    await ok(send(owner, "POST", `/v1/bonus-awards/${award.id}/keep`, { seen: 140 }));
  });

  it("is on the pay statement with how it was worked out, and then locked", async () => {
    const s = await ok(
      send(owner, "POST", "/v1/settlements", {
        driverId: who.id,
        periodStart: month(-1),
        periodEnd: lastOf(-1),
      }),
      201,
    );
    const line = (s.lines as Rec[]).find((l) => l.adjustmentId === award.adjustmentId) as Rec;
    expect(line).toMatchObject({
      kind: "adjustment",
      description: expect.stringMatching(/^Program \d+ bonus, [A-Z][a-z]+ \d{4}$/),
      amount: 150,
      detail: { adjustmentKind: "bonus", bonus: { awardId: award.id, name: prog.name, from: month(-1) } },
    });
    await ok(send(owner, "POST", `/v1/settlements/${s.id}/approve`));
    await refused(send(owner, "POST", `/v1/bonus-awards/${award.id}/undo`, { reason: "x" }), 409, "settled");
    expect(await ok(send(owner, "GET", `/v1/bonus-awards/${award.id}`))).toMatchObject({
      settledOn: { id: s.id },
    });
    const mine = await ok(send(driverH, "GET", `/v1/drivers/${who.id}/bonuses`));
    expect(mine.decided).toMatchObject([{ id: award.id, amount: 150, reason: "Rounded up" }]);
  });
});

describe("what a bonus waits for", () => {
  it("is named, and the office may pay by hand all the same", async () => {
    const who = await newDriver();
    await haul(who.id, inMonth(-1, 5), 1000);
    const open = await haul(who.id, inMonth(-1, 6), 1000, { open: true });
    const accident = await record(who.id, { kind: "accident", occurredOn: inMonth(-1, 7) });
    const prog = await program({
      who: { driverIds: [who.id] },
      base: { basis: "percent", rate: 10 },
      musts: [{ measure: "preventable_accidents", goal: 0 }],
      extras: [{ measure: "fuel_mpg", basis: "amount", steps: [{ goal: 7, rate: 25 }] }],
    });
    const mine = async () => (await review(prog.id)).items.find((i) => i.key === LAST) as Rec;
    const first = await mine();
    expect(first).toMatchObject({ status: "waiting", result: { amount: null, soFar: 50 } });
    expect(first.result.waiting.map((w: Rec) => w.for).sort()).toEqual(["finding", "measure", "trip_open"]);
    await refused(
      decide("approved", [{ programId: prog.id, driverId: who.id, key: LAST, seen: null, reason: "x" }]),
      400,
      "validation",
    );
    await ok(send(safety, "PATCH", `/v1/safety-records/${accident.id}`, { finding: "not_preventable" }));
    await ok(
      send(safety, "PUT", "/v1/driver-measures", {
        month: month(-1).slice(0, 7),
        items: [{ driverId: who.id, measure: "fuel_mpg", value: 7.4 }],
      }),
    );
    await ok(send(owner, "PUT", `/v1/trips/${open.id}/completion`));
    expect(await mine()).toMatchObject({ status: "to_review", result: { amount: 125 } });
  });

  it("counts paperwork by when it came in", async () => {
    const who = await newDriver();
    const quick = await haul(who.id, inMonth(-1, 5), 100);
    const slow = await haul(who.id, inMonth(-1, 6), 100);
    for (const [h, hours] of [
      [quick, 3],
      [slow, 50],
    ] as const) {
      const form = new FormData();
      form.set("metadata", JSON.stringify({ type: "pod", links: [{ kind: "load", id: h.loadId }] }));
      form.append(
        "page",
        new File([new Uint8Array([...Buffer.from(`%PDF-1.4 ${h.id}`)])], "pod.pdf", {
          type: "application/pdf",
        }),
      );
      const res = await t.app.request("/v1/documents", { method: "POST", headers: owner, body: form });
      const doc = await ok(res, 201);
      await t.db
        .update(document)
        .set({ createdAt: new Date(h.ended.getTime() + hours * HOUR) })
        .where(eq(document.id, doc.id));
    }
    const prog = await program({
      who: { driverIds: [who.id] },
      extras: [
        {
          measure: "paperwork_percent",
          basis: "amount",
          steps: [
            { goal: 50, rate: 10 },
            { goal: 100, rate: 60 },
          ],
        },
      ],
    });
    const mine = (await review(prog.id)).items.find((i) => i.key === LAST) as Rec;
    expect(mine.result).toMatchObject({
      amount: 10,
      measured: [{ good: 1, of: 2, against: [{ tripId: slow.id, late: 50 }] }],
    });
  });
});

describe("a program", () => {
  it("is set by those who set pay, with rules that make sense", async () => {
    const body = { name: "Nope", category: "safety", period: "month", startsOn: month(0), rules: {} };
    await refused(send(owner, "POST", "/v1/bonus-programs", body), 400, "validation");
    const rules = { base: { basis: "amount", rate: 100 } };
    await refused(
      send(dispatcher, "POST", "/v1/bonus-programs", { ...body, rules }),
      403,
      "insufficient_scope",
    );
    await refused(
      send(owner, "POST", "/v1/bonus-programs", { ...body, rules, startsOn: inMonth(0, 2) }),
      400,
      "validation",
    );
    await refused(
      send(owner, "POST", "/v1/bonus-programs", {
        ...body,
        rules: { ...rules, who: { driverIds: [customerId] } },
      }),
      400,
      "validation",
    );
    const made = await ok(send(owner, "POST", "/v1/bonus-programs", { ...body, rules }), 201);
    await refused(
      send(owner, "POST", "/v1/bonus-programs", { ...body, name: "NOPE", rules }),
      409,
      "bonus-program-name",
    );
    const keyed = { ...owner, "idempotency-key": "delete-program" };
    await ok(send(keyed, "DELETE", `/v1/bonus-programs/${made.id}`), 204);
    await ok(send(keyed, "DELETE", `/v1/bonus-programs/${made.id}`), 204);
    await refused(send(owner, "GET", `/v1/bonus-programs/${made.id}`), 404, "not-found");
  });

  it("takes new rules from the next period, and ends with one", async () => {
    const prog = await program({ base: { basis: "amount", rate: 100 } });
    const rules = { base: { basis: "amount", rate: 150 } };
    const now = await ok(send(owner, "PATCH", `/v1/bonus-programs/${prog.id}`, { rules }));
    expect(now).toMatchObject({
      rules: { base: { rate: 100 } },
      next: { from: month(1), rules: { base: { rate: 150 } } },
    });
    expect(ProgramOut.parse(now)).toEqual(now);
    await refused(
      send(owner, "PATCH", `/v1/bonus-programs/${prog.id}`, { endsOn: lastOf(-1) }),
      409,
      "bonus-program-state",
    );
    expect(
      await ok(send(owner, "PATCH", `/v1/bonus-programs/${prog.id}`, { endsOn: lastOf(0) })),
    ).toMatchObject({
      endsOn: lastOf(0),
    });
  });

  it("is tried on past months without saving anything", async () => {
    const who = await newDriver();
    await haul(who.id, inMonth(-1, 5), 1000);
    const body = {
      period: "month",
      from: month(-2),
      to: lastOf(-1),
      rules: { who: { driverIds: [who.id] }, base: { basis: "per_mile", rate: 0.05 } },
    };
    const out = await ok(send(owner, "POST", "/v1/bonus-programs/preview", body));
    expect(out).toMatchObject({ total: 50, waiting: 0 });
    expect(out.periods.map((p: Rec) => [p.from, p.total])).toEqual([
      [month(-2), 0],
      [month(-1), 50],
    ]);
  });

  it("shows how every driver stands, the period under way included", async () => {
    const who = await newDriver();
    const prog = await program({ who: { driverIds: [who.id] }, base: { basis: "amount", rate: 5 } });
    const now = await ok(send(owner, "GET", `/v1/bonus-programs/${prog.id}/results`));
    expect(now).toMatchObject({
      from: month(0),
      over: false,
      items: [{ driverId: who.id, result: { noTrips: true } }],
    });
  });
});

describe("bonuses paid by the event", () => {
  it("pay a clean inspection and a referral, once each", async () => {
    const who = await newDriver();
    const hire = await newDriver({
      hiredOn: new Date(Date.parse(today) - 40 * 24 * HOUR).toISOString().slice(0, 10),
    });
    await ok(send(owner, "PUT", `/v1/drivers/${hire.id}/referral`, { referredBy: who.id }));
    await refused(
      send(owner, "PUT", `/v1/drivers/${hire.id}/referral`, { referredBy: hire.id }),
      400,
      "validation",
    );
    const event = (e: unknown, name: string) =>
      program(
        { who: { driverIds: [who.id] }, event: e },
        {
          name,
          period: "event",
          startsOn: new Date(Date.parse(today) - 90 * 24 * HOUR).toISOString().slice(0, 10),
        },
      );
    const clean = await event(
      { on: "clean_inspection", amount: 50, levels: [{ level: 1, amount: 100 }] },
      "Clean",
    );
    const refer = await event(
      {
        on: "referral",
        installments: [
          { days: 30, amount: 500 },
          { days: 90, amount: 700 },
        ],
      },
      "Refer",
    );
    const inspection = await record(who.id, {
      kind: "roadside_inspection",
      occurredOn: inMonth(-1, 15),
      finding: "clean",
      level: 1,
    });
    const [a] = (await review(clean.id)).items as [Rec];
    expect(a).toMatchObject({ key: `inspection:${inspection.id}`, result: { amount: 100 } });
    const [b] = (await review(refer.id)).items as [Rec];
    expect(b).toMatchObject({
      key: `referral:${hire.id}:30`,
      result: { amount: 500, event: { about: hire.name } },
    });
    await ok(
      decide("approved", [
        { programId: clean.id, driverId: who.id, key: a.key, seen: 100 },
        { programId: refer.id, driverId: who.id, key: b.key, seen: 500 },
      ]),
    );
    expect((await review(clean.id)).items).toEqual([]);
    // The inspection was another driver's after all.
    await ok(send(safety, "POST", `/v1/safety-records/${inspection.id}/void`, { reason: "Mistake" }));
    expect((await review(clean.id)).items).toMatchObject([{ status: "changed", result: null }]);
    await refused(send(owner, "DELETE", `/v1/bonus-programs/${clean.id}`), 409, "bonus-program-state");
  });
});

describe("the safety record", () => {
  it("is kept by the safety office", async () => {
    const who = await newDriver();
    const body = { driverId: who.id, kind: "accident", occurredOn: inMonth(-1, 3) };
    await refused(send(dispatcher, "POST", "/v1/safety-records", body), 403, "insufficient_scope");
    await refused(send(driverH, "GET", "/v1/safety-records"), 403, "insufficient_scope");
    await refused(
      send(safety, "POST", "/v1/safety-records", { ...body, finding: "clean" }),
      400,
      "validation",
    );
    await refused(send(safety, "POST", "/v1/safety-records", { ...body, level: 1 }), 400, "validation");
    const made = await ok(send(safety, "POST", "/v1/safety-records", body), 201);
    const list = async (q: string) =>
      ((await ok(send(safety, "GET", `/v1/safety-records?driverId=${who.id}&${q}`))).items as Rec[]).map(
        (r) => r.id,
      );
    expect(await list("undecided=true")).toEqual([made.id]);
    await ok(send(safety, "PATCH", `/v1/safety-records/${made.id}`, { finding: "preventable" }));
    expect(await list("undecided=true")).toEqual([]);
    expect(await list("kind=accident")).toEqual([made.id]);
    await ok(send(safety, "POST", `/v1/safety-records/${made.id}/void`, { reason: "Twice" }));
    await refused(
      send(safety, "PATCH", `/v1/safety-records/${made.id}`, { level: null, finding: null }),
      409,
      "safety-record-void",
    );
  });

  it("takes a month's measures, and gives them back", async () => {
    const who = await newDriver();
    const put = (items: unknown[]) =>
      send(safety, "PUT", "/v1/driver-measures", { month: month(-1).slice(0, 7), items });
    await refused(put([{ driverId: who.id, measure: "idle_percent", value: 101 }]), 400, "validation");
    await ok(put([{ driverId: who.id, measure: "idle_percent", value: 11.5 }]));
    const read = async () =>
      (
        await ok(send(safety, "GET", `/v1/driver-measures?month=${month(-1).slice(0, 7)}&driverId=${who.id}`))
      ).items.map((m: Rec) => [m.measure, m.value]);
    expect(await read()).toEqual([["idle_percent", 11.5]]);
    await ok(put([{ driverId: who.id, measure: "idle_percent", value: null }]));
    expect(await read()).toEqual([]);
  });
});

describe("notices", () => {
  it("tell the office once a day what is ready", async () => {
    const raised = await scanBonuses(t.db, new Date(), 0);
    expect(raised).toBeGreaterThan(0);
    expect(await scanBonuses(t.db, new Date(), 0)).toBe(0);
    const jobs = await t.db
      .select({ payload: job.payload })
      .from(job)
      .where(eq(job.kind, "notifications.fanout"));
    expect(JSON.stringify(jobs)).toContain("bonus.review_ready");
  });
});

describe("records that change around a decision", () => {
  const daysAgo = (d: number) => new Date(Date.parse(today) - d * 24 * HOUR).toISOString().slice(0, 10);
  const hire = (id: string, body: Record<string, unknown>) =>
    ok(send(owner, "PATCH", `/v1/drivers/${id}`, body));

  it("doesn't ask for a sign-on bonus again when the hire date changes", async () => {
    const who = await newDriver({ hiredOn: daysAgo(80) });
    const prog = await program(
      { who: { driverIds: [who.id] }, event: { on: "hired", installments: [{ days: 30, amount: 500 }] } },
      { period: "event", startsOn: daysAgo(300) },
    );
    const award = (
      await ok(decide("approved", [{ programId: prog.id, driverId: who.id, key: "hired:30", seen: 500 }]))
    ).items[0];
    expect(award.to).toBe(daysAgo(50));
    // Later, earlier, and so early that the list no longer looks there.
    for (const days of [60, 90, 200]) {
      await hire(who.id, { hiredOn: daysAgo(days) });
      expect((await review(prog.id)).items).toEqual([]);
    }
    // Not 30 days ago yet: there is no such bonus for now.
    await hire(who.id, { hiredOn: daysAgo(5) });
    expect((await review(prog.id)).items).toMatchObject([
      { status: "changed", result: null, award: { id: award.id } },
    ]);
    await ok(send(owner, "POST", `/v1/bonus-awards/${award.id}/keep`, { seen: null }));
    expect((await review(prog.id)).items).toEqual([]);
  });

  it("flags a bonus whose driver turns out to have left before the period's end", async () => {
    const who = await newDriver();
    await haul(who.id, inMonth(-1, 3), 100);
    const prog = await program({
      who: { driverIds: [who.id], minDaysEmployed: 30 },
      base: { basis: "amount", rate: 100 },
    });
    await ok(decide("approved", [{ programId: prog.id, driverId: who.id, key: LAST, seen: 100 }]));
    expect((await review(prog.id)).items).toEqual([]);
    await hire(who.id, { terminatedOn: inMonth(-1, 10) });
    expect((await review(prog.id)).items).toMatchObject([
      { status: "changed", result: { amount: 0, notEmployed: true } },
    ]);
  });

  it("waits for a trip to be closed before a set amount is paid for it", async () => {
    const who = await newDriver();
    await haul(who.id, inMonth(-1, 3), 100, { open: true });
    const prog = await program({ who: { driverIds: [who.id] }, base: { basis: "amount", rate: 100 } });
    expect((await review(prog.id)).items).toMatchObject([
      { status: "waiting", result: { amount: null, waiting: [{ for: "trip_open" }] } },
    ]);
  });

  it("takes the rules it gave back as no change", async () => {
    const prog = await program({ base: { basis: "per_mile", rate: 0.02 } });
    const same = await ok(
      send(owner, "PATCH", `/v1/bonus-programs/${prog.id}`, { rules: prog.rules, endsOn: lastOf(0) }),
    );
    expect(same).toMatchObject({ next: null, endsOn: lastOf(0) });
  });

  it("describes the rules it answers, each field given", async () => {
    const event = (e: object) =>
      program({ event: e }, { period: "event", startsOn: inMonth(0, 1), category: "other" });
    const amount = 50;
    for (const prog of [
      await program({
        musts: [{ measure: "miles", goal: 1000 }],
        extras: [{ measure: "fuel_mpg", basis: "amount", steps: [{ goal: 7, rate: 25 }] }],
        maxAmount: 500,
      }),
      await event({ on: "clean_inspection", amount }),
      await event({ on: "anniversary", amount }),
      await event({ on: "hired", installments: [{ days: 30, amount }] }),
      await event({ on: "referral", installments: [{ days: 30, amount }] }),
    ])
      expect(ProgramOut.parse(prog)).toEqual(prog);
  });

  it("gives the lists that rules saved by an older version lack", async () => {
    const prog = await program({ base: { basis: "amount", rate: 100 } });
    const { payPlanIds, ...who } = prog.rules.who;
    expect(payPlanIds).toBeNull();
    await t.db
      .update(bonusProgramVersion)
      .set({ rules: { ...prog.rules, who } })
      .where(eq(bonusProgramVersion.programId, prog.id));
    const read = await ok(send(owner, "GET", `/v1/bonus-programs/${prog.id}`));
    expect(read.rules).toEqual(prog.rules);
    const same = send(owner, "PATCH", `/v1/bonus-programs/${prog.id}`, { rules: read.rules });
    expect(await ok(same)).toMatchObject({ next: null });
  });

  it("refuses numbers and days that make no sense", async () => {
    const bad = (rules: unknown) =>
      refused(
        send(owner, "POST", "/v1/bonus-programs", {
          name: `Bad ${++n}`,
          category: "other",
          period: "month",
          startsOn: month(0),
          rules,
        }),
        400,
        "validation",
      );
    await bad({ base: { basis: "amount", rate: 1e-9 } });
    await bad({ base: { basis: "per_mile", rate: 2 } });
    const prog = await program({ base: { basis: "amount", rate: 10 } });
    await refused(
      send(owner, "GET", `/v1/bonus-programs/${prog.id}/results?on=9999-12-31`),
      400,
      "validation",
    );
  });

  it("is decided once when two decide at the same time", async () => {
    const who = await newDriver();
    await haul(who.id, inMonth(-1, 3), 100);
    const prog = await program({ who: { driverIds: [who.id] }, base: { basis: "amount", rate: 100 } });
    const item = { programId: prog.id, driverId: who.id, key: LAST, seen: 100 };
    const both = await Promise.all([decide("approved", [item]), decide("approved", [item])]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const paid = await ok(send(owner, "GET", `/v1/pay-adjustments?driverId=${who.id}`));
    expect(paid.items).toHaveLength(1);
    await refused(
      send(owner, "PATCH", `/v1/pay-adjustments/${paid.items[0].id}`, { occurredOn: "2030-01-01" }),
      409,
      "bonus-decided",
    );
  });

  it("is for the drivers of a fleet, and stands when one leaves it", async () => {
    const west = await ok(send(owner, "POST", "/v1/fleets", { name: `West ${++n}` }), 201);
    const who = await newDriver({ fleetId: west.id });
    const other = await newDriver();
    for (const d of [who, other]) await haul(d.id, inMonth(-1, 3), 100);
    await refused(
      send(owner, "POST", "/v1/bonus-programs", {
        name: `No fleet ${++n}`,
        category: "other",
        period: "month",
        startsOn: month(0),
        rules: { who: { fleetIds: [who.id] }, base: { basis: "amount", rate: 5 } },
      }),
      400,
      "validation",
    );
    const prog = await program({ who: { fleetIds: [west.id] }, base: { basis: "amount", rate: 100 } });
    expect((await review(prog.id)).items.map((i) => i.driverId)).toEqual([who.id]);
    await ok(decide("approved", [{ programId: prog.id, driverId: who.id, key: LAST, seen: 100 }]));
    await hire(who.id, { fleetId: null });
    expect((await review(prog.id)).items).toEqual([]);
  });

  it("is for the drivers a pay plan pays, whoever chose it", async () => {
    const plan = await ok(send(owner, "POST", "/v1/pay-plans", { name: `Teams ${++n}` }), 201);
    const crew = await ok(
      send(owner, "POST", "/v1/fleets", { name: `Teams ${++n}`, payPlanId: plan.id }),
      201,
    );
    const own = await newDriver({ payPlanId: plan.id });
    const byFleet = await newDriver({ fleetId: crew.id });
    const other = await newDriver();
    for (const d of [own, byFleet, other]) await haul(d.id, inMonth(-1, 3), 100);
    const prog = await program({ who: { payPlanIds: [plan.id] }, base: { basis: "amount", rate: 100 } });
    expect((await review(prog.id)).items.map((i) => i.driverId).sort()).toEqual([own.id, byFleet.id].sort());
    await refused(
      send(owner, "POST", "/v1/bonus-programs", {
        name: `No plan ${++n}`,
        category: "other",
        period: "month",
        startsOn: month(0),
        rules: { who: { payPlanIds: [own.id] }, base: { basis: "amount", rate: 5 } },
      }),
      400,
      "validation",
    );
  });

  it("takes an excuse for paperwork at a delivery only", async () => {
    const who = await newDriver();
    const trip = await haul(who.id, inMonth(-1, 3), 100);
    const at = (stop: string) => `/v1/trips/${trip.id}/stops/${stop}/bonus-excuses/paperwork`;
    const pickup = (trip as Rec).stops[0].id;
    await refused(send(owner, "PUT", at(pickup), { reason: "x" }), 400, "validation");
    await ok(send(owner, "PUT", at(trip.delivery), { reason: "Scanner broke" }));
  });
});

describe("a bonus every pay period", () => {
  const plus = (day: string, k: number) =>
    new Date(Date.parse(day) + k * 24 * HOUR).toISOString().slice(0, 10);
  // Today's week began on this Sunday; the last one ended the day before.
  const sunday = plus(today, -new Date(today).getUTCDay());
  const last = { from: plus(sunday, -7), to: plus(sunday, -1) };
  const weekly = { frequency: "weekly", anchor: last.from, payDayOffsetDays: 6 };
  const NONE_IN_90 = { measure: "preventable_accidents", goal: 0, days: 90 };
  let plan: Rec;
  let ann: Rec;
  let bob: Rec;
  let otr: Rec;
  let prog: Rec;

  // A dedicated fleet on a plan of its own: weeks from Sunday, $1,750 at
  // least, and 5 cents a mile on top with no accident in 90 days.
  beforeAll(async () => {
    plan = await ok(
      send(owner, "POST", "/v1/pay-plans", {
        name: "Dedicated",
        payRates: {
          loadedRatePerMile: 0.5,
          deadheadRatePerMile: 0.5,
          extraStopFee: 0,
          detentionRatePerHour: 0,
          freeDwellMinutes: 120,
          lateGraceMinutes: 60,
        },
        paySchedule: weekly,
      }),
      201,
    );
    await ok(
      send(owner, "PUT", `/v1/pay-plans/${plan.id}/minimum-pay`, {
        basis: "pay",
        amount: 1750,
        startsOn: plus(today, -30),
      }),
    );
    const fleet = await ok(send(owner, "POST", "/v1/fleets", { name: "Dedicated", payPlanId: plan.id }), 201);
    ann = await newDriver({ fleetId: fleet.id });
    bob = await newDriver({ fleetId: fleet.id });
    otr = await newDriver();
    for (const d of [ann, bob, otr]) await haul(d.id, plus(last.from, 2), 2000);
    prog = await program(
      {
        who: { payPlanIds: [plan.id] },
        musts: [NONE_IN_90],
        base: { basis: "per_mile", rate: 0.05 },
      },
      { name: "Weekly safety bonus", category: "safety", period: "pay_period", startsOn: plus(sunday, -21) },
    );
  });

  it("is paid on the week's statement, on top of the plan's minimum", async () => {
    await record(bob.id, { kind: "accident", occurredOn: plus(last.to, -60), finding: "preventable" });
    const { items } = await review(prog.id);
    const key = `period:${last.from}`;
    expect(items).toMatchObject([{ driverId: ann.id, key, ...last, result: { amount: 100 } }]);
    await ok(decide("approved", [{ programId: prog.id, driverId: ann.id, key, seen: 100 }]));
    await refused(
      decide("approved", [{ programId: prog.id, driverId: ann.id, key, seen: 100 }]),
      409,
      "bonus-decided",
    );
    const draft = (driverId: string, extra = {}) =>
      ok(send(owner, "POST", "/v1/settlements", { driverId, ...extra }), 201);
    const s = await draft(ann.id);
    expect(s).toMatchObject({ periodStart: last.from, periodEnd: last.to, netPay: 1850 });
    const lines = s.lines as Rec[];
    expect(lines.find((l) => l.kind === "minimum_pay")).toMatchObject({ amount: 750 });
    expect(lines.find((l) => l.kind === "adjustment")).toMatchObject({
      amount: 100,
      description: expect.stringMatching(/^Weekly safety bonus, [A-Z][a-z]{2} \d+ to .*\d{4}$/),
    });
    // The accident costs the bonus, never the minimum.
    expect((await draft(bob.id)).netPay).toBe(1750);
    // Another plan has neither.
    expect((await draft(otr.id, { periodStart: last.from, periodEnd: last.to })).netPay).toBe(1000);
  });

  it("shows who is clear, and from when the others are", async () => {
    const out = await ok(send(owner, "GET", `/v1/bonus-programs/${prog.id}/results?on=${last.to}`));
    expect(out).toMatchObject({ ...last, over: true });
    const of = (id: string) => (out.items as Rec[]).find((i) => i.driverId === id) as Rec;
    expect(out.items).toHaveLength(2);
    expect(of(ann.id)).toMatchObject({ award: { amount: 100 }, result: { musts: [{ met: true }] } });
    expect(of(bob.id)).toMatchObject({
      award: null,
      result: { amount: 0, musts: [{ met: false, days: 90, clearOn: plus(last.to, 30) }] },
    });
    const now = await ok(send(owner, "GET", `/v1/drivers/${bob.id}/bonuses`));
    expect((now.current as Rec[]).find((c) => c.program.id === prog.id)).toMatchObject({
      from: sunday,
      to: plus(sunday, 6),
      rules: { musts: [NONE_IN_90], who: { payPlanIds: null } },
      result: { musts: [{ met: false, clearOn: plus(last.to, 30) }] },
    });
  });

  it("brings a paid week back when an accident of the days before comes to light", async () => {
    const accident = await record(ann.id, {
      kind: "accident",
      occurredOn: plus(last.from, -30),
      finding: "preventable",
    });
    expect((await review(prog.id)).items).toMatchObject([
      { driverId: ann.id, status: "changed", result: { amount: 0 }, award: { amount: 100 } },
    ]);
    await ok(send(safety, "POST", `/v1/safety-records/${accident.id}/void`, { reason: "Another driver" }));
    expect((await review(prog.id)).items).toEqual([]);
  });

  it("pays no day twice after the pay schedule changes", async () => {
    // Weeks from Monday now, which cross the week that was paid.
    await ok(
      send(owner, "PATCH", `/v1/pay-plans/${plan.id}`, {
        paySchedule: { ...weekly, anchor: plus(last.from, 1) },
      }),
    );
    await haul(ann.id, plus(last.from, -2), 100);
    const { items } = await review(prog.id);
    const cut = { from: plus(last.from, -6), to: plus(last.from, -1) };
    expect(items).toMatchObject([{ driverId: ann.id, ...cut, result: { amount: 5 } }]);
    const key = `period:${cut.from}`;
    await ok(decide("approved", [{ programId: prog.id, driverId: ann.id, key, seen: 5 }]));
    expect((await review(prog.id)).items).toEqual([]);
    // The week that was paid is still followed over its own days.
    await haul(ann.id, last.to, 100);
    expect((await review(prog.id)).items).toMatchObject([
      { status: "changed", ...last, result: { amount: 105 }, award: { amount: 100 } },
    ]);
  });

  it("pays a set amount once over a change of schedule, and by the schedule of who pays", async () => {
    const own = async (paySchedule: Record<string, unknown>) =>
      ok(send(owner, "POST", "/v1/pay-plans", { name: `Own ${++n}`, copyFrom: plan.id, paySchedule }), 201);
    const [weeks, fortnights] = [await own(weekly), await own({ ...weekly, frequency: "biweekly" })];
    const boss = await newDriver({ classification: "owner_operator", payPlanId: weeks.id });
    const hired = await newDriver({ settlesThroughDriverId: boss.id, payPlanId: fortnights.id });
    for (const day of [plus(last.from, -6), plus(last.from, 1)]) await haul(hired.id, day, 100);
    const flat = await program(
      { who: { driverIds: [hired.id] }, base: { basis: "amount", rate: 70 } },
      { period: "pay_period", startsOn: plus(last.from, -7) },
    );
    const of = async () =>
      (await review(flat.id)).items.map((i) => [i.from, i.to, i.result.amount, i.result.cut]).sort();
    const before = plus(last.from, -7);
    expect(await of()).toEqual([
      [before, plus(before, 6), 70, null],
      [last.from, last.to, 70, null],
    ]);
    const award = await ok(
      decide("approved", [{ programId: flat.id, driverId: hired.id, key: `period:${last.from}`, seen: 70 }]),
    );
    // By their own plan now: two weeks at a time, from the week that was paid.
    await ok(send(owner, "PATCH", `/v1/drivers/${hired.id}`, { settlesThroughDriverId: null }));
    expect(await of()).toEqual([[before, plus(before, 6), 35, { days: 7, of: 14 }]]);
    // Undone, those days belong to the fortnight that holds them.
    await ok(
      send(owner, "POST", `/v1/bonus-awards/${award.items[0].id}/undo`, { reason: "Paid by the fortnight" }),
    );
    expect(await of()).toEqual([[before, plus(before, 6), 35, { days: 7, of: 14 }]]);
    // A key that names no such day is a mistake of the caller.
    for (const key of ["period:9999-12-31", "period:0000-01-01", "period:x"])
      await refused(
        decide("approved", [{ programId: flat.id, driverId: hired.id, key, seen: 70 }]),
        400,
        "validation",
      );
  });

  it("tells a driver the rules of a bonus still to come", async () => {
    const event = { on: "hired", installments: [{ days: 30, amount: 500 }] };
    const who = await newDriver({ hiredOn: today });
    const prog = await program(
      { who: { driverIds: [who.id] }, event },
      { period: "event", startsOn: month(0) },
    );
    const { current } = await ok(send(owner, "GET", `/v1/drivers/${who.id}/bonuses`));
    expect((current as Rec[]).find((c) => c.program.id === prog.id)).toMatchObject({
      from: plus(today, 30),
      rules: { event, who: { driverIds: null } },
    });
  });

  it("shows each driver's own periods when they are paid by different schedules", async () => {
    const monthly = await ok(
      send(owner, "POST", "/v1/pay-plans", {
        name: `Monthly ${++n}`,
        copyFrom: plan.id,
        paySchedule: { frequency: "monthly", payDayOffsetDays: 0 },
      }),
      201,
    );
    const who = await newDriver({ payPlanId: monthly.id });
    const both = await program(
      { who: { driverIds: [who.id, bob.id] }, base: { basis: "amount", rate: 70 } },
      { period: "pay_period", startsOn: month(-1) },
    );
    const out = await ok(send(owner, "GET", `/v1/bonus-programs/${both.id}/results?on=${lastOf(-1)}`));
    const mine = (out.items as Rec[]).filter((i) => i.driverId === who.id);
    expect(mine[0]).toMatchObject({ from: month(-1), to: lastOf(-1), result: { cut: null } });
    expect((out.items as Rec[]).some((i) => i.driverId === bob.id && i.from !== month(-1))).toBe(true);
  });

  it("takes new rules for periods that begin from tomorrow, and any first and last day", async () => {
    const base = { basis: "per_mile", rate: 0.06 };
    const out = await ok(
      send(owner, "PATCH", `/v1/bonus-programs/${prog.id}`, { rules: { base }, endsOn: plus(today, 9) }),
    );
    expect(out).toMatchObject({ endsOn: plus(today, 9), next: { from: plus(today, 1), rules: { base } } });
  });

  it("is tried on past weeks, and refuses what is kept by the month", async () => {
    const ask = (rules: Record<string, unknown>) =>
      send(owner, "POST", "/v1/bonus-programs/preview", { period: "pay_period", rules, ...last });
    const base = { basis: "amount", rate: 10 };
    const who = { driverIds: [otr.id] };
    expect(await ok(ask({ who, base }))).toMatchObject({ total: 10, periods: [{ total: 10 }] });
    await refused(ask({ base, musts: [{ measure: "fuel_mpg", goal: 7 }] }), 400, "validation");
    await refused(ask({ base, musts: [{ measure: "miles", goal: 7, days: 90 }] }), 400, "validation");
  });

  it("gives what older rules and decisions lack", async () => {
    const [version] = await t.db
      .select()
      .from(bonusProgramVersion)
      .where(eq(bonusProgramVersion.programId, prog.id));
    const old = { ...version?.rules, musts: [{ measure: "preventable_accidents", goal: 0 }] };
    await t.db
      .update(bonusProgramVersion)
      .set({ rules: old as never })
      .where(eq(bonusProgramVersion.programId, prog.id));
    const now = await ok(send(owner, "GET", `/v1/bonus-programs/${prog.id}`));
    expect(ProgramOut.parse(now).rules.musts).toEqual([{ ...NONE_IN_90, days: null }]);
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/bonus-awards");
  await expectPages(t.app, owner, "/v1/safety-records");
});
