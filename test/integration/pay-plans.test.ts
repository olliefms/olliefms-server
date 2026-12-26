import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { driver as driverTable, events, payPlan } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
// biome-ignore lint/suspicious/noExplicitAny: answers are checked field by field
type Any = any;

let t: TestApp;
let owner: H;
let dispatcher: H;
let noPay: H;
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

async function call(h: H, method: string, path: string, body?: unknown, extra: H = {}) {
  const res = await t.app.request(path, {
    method,
    headers: { ...h, "content-type": "application/json", ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Any };
}
async function ok(method: string, path: string, body?: unknown, status = method === "POST" ? 201 : 200) {
  const res = await call(owner, method, path, body);
  expect(res.status, `${method} ${path} ${JSON.stringify(res.body)}`).toBe(status);
  return res.body;
}
const slug = (r: { body: Any }) => String(r.body.type).split("/").pop();
const payOf = (id: string) => ok("GET", `/v1/drivers/${id}/pay`);
const terms = (pay: Any) => ({
  payRates: pay.payRates,
  paySchedule: pay.paySchedule,
  perDiem: pay.perDiem,
  minimumPay: pay.minimumPay,
});

const ids: Record<string, string> = {};
const plans: Record<string, Any> = {};
let sent: Any;

beforeAll(async () => {
  t = await testApp();
  const signIn = async (role: "owner" | "dispatcher") => {
    await createUser(t, { username: `pp-${role}`, password: PASSWORD, roles: [role] });
    return (await accessTokenFor(t, `pp-${role}`)).headers;
  };
  owner = await signIn("owner");
  dispatcher = await signIn("dispatcher");
  noPay = (
    await accessTokenFor(t, "pp-owner", [
      SCOPE.driversRead,
      SCOPE.driversWrite,
      SCOPE.terminalsRead,
      SCOPE.terminalsWrite,
    ])
  ).headers;

  // A company as it was before plans: four terminals, two of them alike.
  const place = await ok("POST", "/v1/facilities", {
    name: "Yard",
    address: {
      line1: "1 Main",
      line2: null,
      city: "Dallas",
      state: "TX",
      postalCode: "75201",
      country: "US",
    },
    lat: 32.78,
    lng: -96.8,
    timezone: "America/Chicago",
  });
  await ok("PUT", "/v1/settings/pay-schedule", {
    paySchedule: { frequency: "weekly", anchor: day(-7), payDayOffsetDays: 4 },
  });
  await ok("PUT", "/v1/settings/minimum-pay", { basis: "pay", amount: 900 });
  const at = async (key: string, body: object) => {
    ids[key] = (await ok("POST", "/v1/terminals", { name: key, timezone: "America/Chicago", ...body })).id;
  };
  const rates = { payMethod: "per_mile", loadedRatePerMile: 0.6, deadheadRatePerMile: 0.5 };
  await at("Dallas", { facilityId: place.id, payRates: rates });
  await at("Reno", {
    payRates: { ...rates, loadedRatePerMile: 0.7 },
    paySchedule: { frequency: "biweekly", anchor: day(-14), payDayOffsetDays: 2 },
  });
  await at("Tulsa", { payRates: rates });
  await at("Salem", {});
  await ok("PUT", `/v1/terminals/${ids.Reno}/per-diem`, {
    method: "per_day",
    dailyAmount: 60,
    startsOn: day(-20),
  });
  const hire = async (key: string, body: object) => {
    ids[key] = (await ok("POST", "/v1/drivers", { name: key, ...body })).id;
  };
  await hire("dal", { terminalId: ids.Dallas });
  await hire("dalOwn", { terminalId: ids.Dallas, payRates: { loadedRatePerMile: 0.9 } });
  await hire("ren", { terminalId: ids.Reno });
  await hire("tul", { terminalId: ids.Tulsa });
  await hire("sal", { terminalId: ids.Salem });
  await hire("loose", { terminalId: null });
  const truck = await ok("POST", "/v1/trucks", { unitNumber: "9001" });
  const made = await ok("POST", "/v1/trips", {
    truckId: truck.id,
    driverId: ids.ren,
    stops: [
      { kind: "waypoint", facilityId: place.id },
      { kind: "waypoint", facilityId: place.id },
    ],
  });
  await ok("PUT", `/v1/trips/${made.id}/dispatch`);
  sent = await ok("GET", `/v1/trips/${made.id}`);
}, 120_000);
afterAll(async () => {
  await t?.stop();
});

describe("moving a company from terminals to pay plans", () => {
  const people = ["dal", "dalOwn", "ren", "tul", "sal", "loose"];

  it("shows what it would do, and does nothing", async () => {
    const res = await call(owner, "POST", "/v1/pay-plans/preview", { fromTerminals: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.drivers).toHaveLength(people.length);
    for (const d of res.body.drivers) expect(d.changed).toEqual([]);
    expect(await ok("GET", "/v1/pay-plans")).toMatchObject({ items: [] });
    expect(await t.db.select().from(events).where(eq(events.entityKind, "pay_plan"))).toHaveLength(0);
    expect((await payOf(ids.ren as string)).rateSources.loadedRatePerMile).toBe("terminal");
  });

  it("keeps everyone's pay, a plan for each different set of terms", async () => {
    const before = new Map(
      await Promise.all(people.map(async (k) => [k, await payOf(ids[k] as string)] as const)),
    );
    expect(before.get("ren")).toMatchObject({
      payPlan: null,
      payRates: { loadedRatePerMile: 0.7 },
      paySchedule: { frequency: "biweekly" },
      perDiem: { dailyAmount: 60, startsOn: day(-20) },
    });
    expect((await call(dispatcher, "POST", "/v1/pay-plans/from-terminals")).status).toBe(403);
    const moved = await ok("POST", "/v1/pay-plans/from-terminals", undefined, 200);
    expect(moved.moved).toBe(true);
    expect(moved.plans.map((p: Any) => [p.name, p.terminals])).toEqual([
      ["Dallas", ["Dallas", "Tulsa"]],
      ["Reno", ["Reno"]],
      ["Salem", ["Salem"]],
    ]);
    expect(moved.withoutTerminal.map((d: Any) => d.name)).toEqual(["loose"]);
    for (const p of (await ok("GET", "/v1/pay-plans")).items) plans[p.name] = p;
    expect(plans.Dallas).toMatchObject({ isDefault: true, drivers: 3, fleets: 0 });
    expect(plans.Reno).toMatchObject({ isDefault: false, drivers: 1, hasPerDiem: true });
    expect(plans.Salem).toMatchObject({ drivers: 2 });
    for (const k of people) {
      const after = await payOf(ids[k] as string);
      expect(terms(after), k).toEqual(terms(before.get(k)));
      expect(after.payPlan).not.toBeNull();
    }
    expect((await payOf(ids.dal as string)).payPlan).toMatchObject({ name: "Dallas", chosenBy: "company" });
    expect(await ok("GET", "/v1/settings/time-zone")).toMatchObject({ source: "company" });
    // Once only.
    expect(await ok("POST", "/v1/pay-plans/from-terminals", undefined, 200)).toMatchObject({ moved: false });
  });

  it("leaves a trip already sent as it was", async () => {
    const now = await ok("GET", `/v1/trips/${sent.id}`);
    expect(now.pay).toEqual(sent.pay);
  });

  it("answers programs from before plans with the terminal's plan", async () => {
    const reno = await ok("GET", `/v1/terminals/${ids.Reno}`);
    expect(reno).toMatchObject({
      payRates: { loadedRatePerMile: 0.7 },
      paySchedule: { frequency: "biweekly" },
    });
    // Its plan is its alone, so a change goes to the plan.
    const changed = await ok("PATCH", `/v1/terminals/${ids.Reno}`, {
      name: "Reno yard",
      payRates: { ...reno.payRates, tonuPay: 80 },
      paySchedule: reno.paySchedule,
    });
    expect(changed).toMatchObject({ name: "Reno yard", payRates: { tonuPay: 80 } });
    expect((await ok("GET", `/v1/pay-plans/${plans.Reno.id}`)).payRates.tonuPay).toBe(80);
    expect((await ok("GET", `/v1/terminals/${ids.Reno}/per-diem`)).own.dailyAmount).toBe(60);
    // Dallas and Tulsa share one: saving the same pay is no change, another is refused.
    const tulsa = await ok("GET", `/v1/terminals/${ids.Tulsa}`);
    await ok("PATCH", `/v1/terminals/${ids.Tulsa}`, { payRates: tulsa.payRates, notes: "South gate" });
    const refused = await call(owner, "PATCH", `/v1/terminals/${ids.Tulsa}`, { payRates: { tonuPay: 5 } });
    expect([refused.status, slug(refused)]).toEqual([409, "pay-plans-in-use"]);
    // A driver hired at a terminal gets the pay that terminal had.
    const hired = await ok("POST", "/v1/drivers", { name: "New at Reno", terminalId: ids.Reno });
    expect(hired.payPlanId).toBe(plans.Reno.id);
    expect((await ok("POST", "/v1/drivers", { name: "New", terminalId: ids.Dallas })).payPlanId).toBeNull();
    const boise = await ok("POST", "/v1/terminals", {
      name: "Boise",
      timezone: "America/Boise",
      payRates: { flatPerTrip: 300 },
    });
    expect(boise.payRates.flatPerTrip).toBe(300);
    const { items } = await ok("GET", "/v1/pay-plans");
    expect(items.find((p: Any) => p.name === "Boise")).toMatchObject({ isDefault: false });
  });
});

describe("pay plans", () => {
  it("are chosen by the driver's record, else the fleet's, else the company's", async () => {
    plans.team = await ok("POST", "/v1/pay-plans", {
      name: "Teams",
      copyFrom: plans.Dallas.id,
      payRates: { loadedRatePerMile: 0.4 },
    });
    expect(plans.team).toMatchObject({
      isDefault: false,
      payRates: { loadedRatePerMile: 0.4, deadheadRatePerMile: 0.5 },
    });
    plans.flat = await ok("POST", "/v1/pay-plans", {
      name: "Flat",
      payRates: { payMethod: "flat", flatPerTrip: 500 },
    });
    ids.fleet = (await ok("POST", "/v1/fleets", { name: "Teams", payPlanId: plans.team.id })).id;
    await ok("PATCH", `/v1/drivers/${ids.dal}`, { fleetId: ids.fleet });
    expect((await payOf(ids.dal as string)).payPlan).toMatchObject({ name: "Teams", chosenBy: "fleet" });
    await ok("PATCH", `/v1/drivers/${ids.dal}`, { payPlanId: plans.flat.id });
    expect(await payOf(ids.dal as string)).toMatchObject({
      payPlan: { name: "Flat", chosenBy: "driver" },
      payRates: { flatPerTrip: 500, loadedRatePerMile: null },
      minimumPay: { from: "company", amount: 900 },
    });
    const listed = await ok("GET", `/v1/drivers?payPlanId=${plans.flat.id}`);
    expect(listed.items.map((d: Any) => d.id)).toEqual([ids.dal]);
    expect(
      (await ok("GET", `/v1/drivers?payPlanId=${plans.Dallas.id}`)).items.map((d: Any) => d.name),
    ).toEqual(expect.arrayContaining(["dalOwn", "tul"]));
  });

  it("take the right to change pay, even by way of a fleet", async () => {
    expect((await call(noPay, "GET", "/v1/pay-plans")).status).toBe(403);
    expect((await call(noPay, "GET", `/v1/drivers?payPlanId=${plans.flat.id}`)).status).toBe(403);
    const seen = await call(noPay, "GET", `/v1/drivers/${ids.dal}`);
    expect(seen.body).not.toHaveProperty("payPlanId");
    expect((await call(noPay, "GET", `/v1/fleets/${ids.fleet}`)).body).not.toHaveProperty("payPlanId");
    for (const [method, path, body] of [
      ["PATCH", `/v1/drivers/${ids.tul}`, { payPlanId: plans.flat.id }],
      ["PATCH", `/v1/drivers/${ids.tul}`, { fleetId: ids.fleet }],
      ["POST", `/v1/fleets/${ids.fleet}/members`, { driverIds: [ids.tul] }],
      ["PATCH", `/v1/fleets/${ids.fleet}`, { payPlanId: null }],
      ["POST", "/v1/fleets", { name: "X", payPlanId: plans.flat.id }],
    ] as const)
      expect((await call(noPay, method, path, body)).status, `${method} ${path}`).toBe(403);
    // A fleet that pays as they are paid already is no change of pay.
    const plain = await ok("POST", "/v1/fleets", { name: "Plain" });
    expect((await call(noPay, "PATCH", `/v1/drivers/${ids.tul}`, { fleetId: plain.id })).status).toBe(200);
  });

  it("say whose pay a change would change, and by how much", async () => {
    const res = await call(owner, "POST", "/v1/pay-plans/preview", {
      planId: plans.Dallas.id,
      payRates: { loadedRatePerMile: 0.65 },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const names = res.body.drivers.map((d: Any) => d.name);
    expect(names).toContain("tul");
    // Paid by a rate of their own, whatever the plan says.
    expect(names).not.toContain("dalOwn");
    const tul = res.body.drivers.find((d: Any) => d.name === "tul");
    expect(tul).toMatchObject({
      changed: ["payRates"],
      before: { payRates: { loadedRatePerMile: 0.6 } },
      after: { payRates: { loadedRatePerMile: 0.65 } },
    });
    expect((await payOf(ids.tul as string)).payRates.loadedRatePerMile).toBe(0.6);
    const moved = await call(owner, "POST", "/v1/pay-plans/preview", {
      driverIds: [ids.tul],
      payPlanId: plans.Reno.id,
    });
    expect(moved.body.drivers).toHaveLength(1);
    expect(moved.body.drivers[0].changed).toEqual(["payRates", "paySchedule", "perDiem"]);
    const group = await call(owner, "POST", "/v1/pay-plans/preview", {
      planId: plans.Salem.id,
      minimumPay: { basis: "pay", amount: 1000 },
    });
    expect(group.body.drivers.map((d: Any) => d.changed)).toEqual([["minimumPay"], ["minimumPay"]]);
  });

  it("start per diem on the day a driver joins the plan, and never lose days already owed", async () => {
    await ok("PATCH", `/v1/drivers/${ids.tul}`, { payPlanId: plans.Reno.id });
    const joined = await payOf(ids.tul as string);
    expect(joined.perDiem.dailyAmount).toBe(60);
    expect(joined.perDiem.startsOn > day(-3)).toBe(true);
    // On per diem already: the first day stays, though the new plan began later.
    const late = await ok("POST", "/v1/pay-plans", { name: "Late", copyFrom: plans.Reno.id });
    await ok("PUT", `/v1/pay-plans/${late.id}/per-diem`, {
      method: "per_day",
      dailyAmount: 70,
      startsOn: day(-1),
    });
    await ok("PATCH", `/v1/drivers/${ids.ren}`, { payPlanId: late.id });
    expect((await payOf(ids.ren as string)).perDiem).toMatchObject({ dailyAmount: 70, startsOn: day(-20) });
  });

  it("switched on for per diem, pay nobody from a first day left from another plan", async () => {
    // ren has day(-20) of their own from the test before.
    const none = await ok("POST", "/v1/pay-plans", { name: "No per diem" });
    await ok("PATCH", `/v1/drivers/${ids.ren}`, { payPlanId: none.id });
    expect((await payOf(ids.ren as string)).perDiem).toBeNull();
    const on = await ok("PUT", `/v1/pay-plans/${none.id}/per-diem`, { method: "per_day", dailyAmount: 50 });
    expect((await payOf(ids.ren as string)).perDiem.startsOn).toBe(on.effective.startsOn);
    expect(on.effective.startsOn > day(-3)).toBe(true);
  });

  it("have a minimum of their own, over the company's", async () => {
    await ok("PUT", `/v1/pay-plans/${plans.flat.id}/minimum-pay`, { basis: "pay", amount: 1200 });
    expect((await payOf(ids.dal as string)).minimumPay).toMatchObject({ amount: 1200, from: "plan" });
    await ok("PUT", `/v1/drivers/${ids.dal}/minimum-pay`, { basis: "none" });
    expect((await payOf(ids.dal as string)).minimumPay).toMatchObject({ basis: "none", from: "own" });
    await ok("DELETE", `/v1/drivers/${ids.dal}/minimum-pay`);
    await ok("DELETE", `/v1/pay-plans/${plans.flat.id}/minimum-pay`);
    expect((await payOf(ids.dal as string)).minimumPay).toMatchObject({ amount: 900, from: "company" });
  });

  it("make another plan the company's, for those with no other", async () => {
    const was = plans.Dallas;
    const next = await ok("PATCH", `/v1/pay-plans/${plans.team.id}`, { isDefault: true });
    expect(next.isDefault).toBe(true);
    expect((await ok("GET", `/v1/pay-plans/${was.id}`)).isDefault).toBe(false);
    expect((await payOf(ids.dalOwn as string)).payPlan).toMatchObject({ name: "Teams", chosenBy: "company" });
    const refused = await call(owner, "PATCH", `/v1/pay-plans/${plans.team.id}`, { isDefault: false });
    expect(slug(refused)).toBe("pay-plan-in-use");
    await ok("PATCH", `/v1/pay-plans/${was.id}`, { isDefault: true });
    expect(await t.db.select().from(payPlan).where(eq(payPlan.isDefault, true))).toHaveLength(1);
  });

  it("are archived only when no one is on them, and then take nobody", async () => {
    for (const id of [plans.Dallas.id, plans.flat.id, plans.team.id])
      expect(slug(await call(owner, "PATCH", `/v1/pay-plans/${id}`, { archived: true }))).toBe(
        "pay-plan-in-use",
      );
    await ok("PATCH", `/v1/drivers/${ids.dal}`, { payPlanId: null });
    await ok("PATCH", `/v1/pay-plans/${plans.flat.id}`, { archived: true });
    const put = await call(owner, "PATCH", `/v1/drivers/${ids.dal}`, { payPlanId: plans.flat.id });
    expect([put.status, slug(put)]).toEqual([409, "pay-plan-unavailable"]);
    expect(slug(await call(owner, "POST", "/v1/pay-plans", { name: "RENO" }))).toBe("name-taken");
  });

  it("send a trip under the plan's name, and keep it", async () => {
    const [d] = await t.db
      .select()
      .from(driverTable)
      .where(eq(driverTable.id, ids.sal as string));
    expect(d?.payPlanId).toBe(plans.Salem.id);
    await ok("PATCH", `/v1/pay-plans/${plans.Salem.id}`, { payRates: { loadedRatePerMile: 0.55 } });
    const truck = await ok("POST", "/v1/trucks", { unitNumber: "9002" });
    const place = (await ok("GET", "/v1/facilities")).items[0].id;
    const trip = await ok("POST", "/v1/trips", {
      truckId: truck.id,
      driverId: ids.sal,
      stops: [
        { kind: "waypoint", facilityId: place },
        { kind: "waypoint", facilityId: place },
      ],
    });
    await ok("PUT", `/v1/trips/${trip.id}/dispatch`);
    await ok("PATCH", `/v1/pay-plans/${plans.Salem.id}`, {
      name: "West",
      payRates: { loadedRatePerMile: 0.99 },
    });
    const [pay] = (await ok("GET", `/v1/trips/${trip.id}`)).pay;
    expect(pay).toMatchObject({
      payPlan: { id: plans.Salem.id, name: "Salem" },
      rates: { loadedRatePerMile: { value: 0.55, source: "plan" } },
    });
  });

  it("leave a terminal on the company's plan when its own is archived, and give it one again", async () => {
    const boise = (await ok("GET", "/v1/terminals")).items.find((x: Any) => x.name === "Boise");
    const plan = (await ok("GET", "/v1/pay-plans")).items.find((x: Any) => x.name === "Boise");
    await ok("PATCH", `/v1/pay-plans/${plan.id}`, { archived: true });
    const company = (await ok("GET", "/v1/pay-plans")).items.find((x: Any) => x.isDefault);
    expect((await ok("GET", `/v1/terminals/${boise.id}`)).payRates).toEqual(company.payRates);
    expect((await ok("POST", "/v1/drivers", { name: "B", terminalId: boise.id })).payPlanId).toBeNull();
    const refused = await call(owner, "PATCH", `/v1/terminals/${boise.id}`, { payRates: { tonuPay: 9 } });
    expect(slug(refused)).toBe("pay-plans-in-use");
    const empty = await ok("POST", "/v1/terminals", { name: "Ogden", timezone: "America/Denver" });
    const set = await ok("PATCH", `/v1/terminals/${empty.id}`, { payRates: { tonuPay: 9 } });
    expect(set.payRates.tonuPay).toBe(9);
    expect((await ok("GET", `/v1/pay-plans/${company.id}`)).payRates.tonuPay).toBeNull();
  });

  it("show pay only to who may read it", async () => {
    const writer = (await accessTokenFor(t, "pp-owner", [SCOPE.payWrite])).headers;
    const made = await call(writer, "POST", "/v1/pay-plans", { name: "Blind", copyFrom: plans.Dallas.id });
    expect(made.status).toBe(201);
    expect(made.body).not.toHaveProperty("payRates");
    const look = await call(writer, "POST", "/v1/pay-plans/preview", {
      driverIds: [ids.dal],
      payPlanId: made.body.id,
    });
    expect(look.status).toBe(403);
  });

  it("show old and new values in the history", async () => {
    const found = await t.db
      .select()
      .from(events)
      .where(and(eq(events.entityId, plans.Salem.id), eq(events.type, "pay_plan.updated")));
    expect(found.at(-1)?.payload).toMatchObject({
      changed: ["name", "payRates"],
      before: { name: "Salem" },
      after: { name: "West" },
    });
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/pay-plans?archived=any");
  await expectPages(t.app, owner, "/v1/drivers?archived=any");
});
