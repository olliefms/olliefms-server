import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { job, principal, trailerHitch, truckSeat } from "../../src/db/schema/index.js";
import { STANDARD_ITEMS } from "../../src/inspections/items.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, switchTabletsOn, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Driver vehicle inspection reports (decisions IR1 to IR16,
// docs/design/inspection-reports.md).

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const HOUR = 3_600_000;
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("wheel")]);

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Item = { key: string; result: string };
// biome-ignore lint/suspicious/noExplicitAny: answers are read field by field.
type Any = any;

let t: TestApp;
let owner: H;
let n = 0;

function send(h: H, method: string, path: string, body?: unknown) {
  return t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function ok(res: Response | Promise<Response>, status = 200): Promise<Any> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return r.json();
}
async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

const newTruck = async (): Promise<Rec> => {
  n += 1;
  return ok(
    send(owner, "POST", "/v1/trucks", { unitNumber: `IR-${n}`, plate: `P${n}`, plateState: "TN" }),
    201,
  );
};
const newTrailer = async (): Promise<Rec> => {
  n += 1;
  return ok(send(owner, "POST", "/v1/trailers", { unitNumber: `IRT-${n}`, type: "dry_van" }), 201);
};
async function newDriver() {
  n += 1;
  const username = `ir-drv-${n}`;
  await createUser(t, { username, password: PASSWORD, roles: ["driver"] });
  const [pr] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, username));
  const driver: Rec = await ok(
    send(owner, "POST", "/v1/drivers", { name: `Inspector ${n}`, principalId: pr?.id }),
    201,
  );
  return { driver, headers: (await accessTokenFor(t, username)).headers };
}
const seat = (truckId: string, driverIds: string[]) =>
  ok(send(owner, "PUT", `/v1/trucks/${truckId}/roster`, { driverIds }));
const hook = (h: H, trailerIds: string[]) =>
  ok(
    send(h, "PUT", "/v1/me/equipment/trailers", { trailers: trailerIds.map((trailerId) => ({ trailerId })) }),
  );
async function rig() {
  const [me, truck, trailer] = await Promise.all([newDriver(), newTruck(), newTrailer()]);
  await seat(truck.id, [me.driver.id]);
  await hook(me.headers, [trailer.id]);
  return { ...me, truck, trailer };
}

const answers = (kind: "truck" | "trailer", defects: string[] = []): Item[] =>
  STANDARD_ITEMS[kind].map((i) => ({ key: i.key, result: defects.includes(i.key) ? "defect" : "ok" }));
const report = (truckId: string, more: Record<string, unknown> = {}) => ({
  submissionId: randomUUID(),
  kind: "post_trip",
  truckId,
  inspectedAt: new Date().toISOString(),
  signedName: "Pat Driver",
  truck: { items: answers("truck") },
  ...more,
});
const file = (h: H, body: unknown, status = 201) => ok(send(h, "POST", "/v1/me/inspections", body), status);
const form = (h: H) => ok(send(h, "GET", "/v1/me/inspections/form"));
const isOut = async (kind: "trucks" | "trailers", id: string) =>
  (await ok(send(owner, "GET", `/v1/${kind}/${id}`))).outOfService;

beforeAll(async () => {
  t = await testApp();
  await switchTabletsOn(t.db);
  await createUser(t, { username: "ir-owner", password: PASSWORD, roles: ["owner"] });
  owner = (await accessTokenFor(t, "ir-owner")).headers;
});
afterAll(async () => {
  await t?.stop();
});

describe("a signed report", () => {
  it("covers the truck and its trailer, and makes each defect a defect", async () => {
    const me = await rig();
    const start = await form(me.headers);
    expect(start.units.map((u: Any) => [u.kind, u.id])).toEqual([
      ["truck", me.truck.id],
      ["trailer", me.trailer.id],
    ]);
    expect(start).toMatchObject({ toReview: [], ask: { preTrip: true, postTrip: true } });
    expect(start.items.truck.filter((i: Any) => i.required)).toHaveLength(11);

    const saved = await file(
      me.headers,
      report(me.truck.id, {
        odometer: 512_000,
        truck: {
          items: answers("truck", ["lights"]),
          defects: [{ itemKey: "lights", description: "Left marker out" }],
        },
        trailers: [
          {
            trailerId: me.trailer.id,
            items: answers("trailer", ["tires"]),
            defects: [{ itemKey: "tires", description: "Flat outer dual", unsafe: true }],
          },
        ],
      }),
    );
    expect(saved).toMatchObject({
      kind: "post_trip",
      odometer: 512_000,
      driverIds: [me.driver.id],
      signature: { name: "Pat Driver", driverId: me.driver.id, driverName: me.driver.name, viaTablet: false },
      units: [
        { kind: "truck", condition: "defects", plate: me.truck.plate, awaitsReview: true },
        { kind: "trailer", condition: "unsafe", awaitsReview: true },
      ],
    });
    expect(saved.signature.statement).toContain("Every defect");
    expect(saved.units[0].defects[0]).toMatchObject({
      itemKey: "lights",
      category: "electrical",
      status: "open",
      certification: null,
      seenAgain: false,
    });
    expect(await isOut("trucks", me.truck.id)).toBe(false);
    expect(await isOut("trailers", me.trailer.id)).toBe(true);
    const defect = await ok(
      send(owner, "GET", `/v1/maintenance/defects/${saved.units[1].defects[0].defectId}`),
    );
    expect(defect).toMatchObject({
      trailerId: me.trailer.id,
      unsafe: true,
      inspectionIds: [saved.id],
      reportedByDriverIds: [me.driver.id],
    });

    const listed = await ok(
      send(owner, "GET", `/v1/maintenance/inspections?trailerId=${me.trailer.id}&withDefects=true`),
    );
    expect(listed.items.map((r: Any) => r.id)).toEqual([saved.id]);
    expect(
      (await ok(send(owner, "GET", `/v1/maintenance/inspections?driverId=${me.driver.id}&withDefects=false`)))
        .items,
    ).toEqual([]);
    const today = new Date().toISOString().slice(0, 10);
    expect(
      (
        await ok(
          send(owner, "GET", `/v1/maintenance/inspections?truckId=${me.truck.id}&from=${today}&to=${today}`),
        )
      ).items,
    ).toHaveLength(1);
    expect((await ok(send(me.headers, "GET", "/v1/me/inspections"))).items).toHaveLength(1);
    await expectPages(t.app, me.headers, "/v1/me/inspections", 1);

    for (const [h, path] of [
      [owner, `/v1/maintenance/inspections/${saved.id}/pdf`],
      [me.headers, `/v1/me/inspections/${saved.id}/pdf`],
    ] as const) {
      const pdf = await send(h, "GET", path);
      expect(pdf.status).toBe(200);
      expect(
        Buffer.from(await pdf.arrayBuffer())
          .subarray(0, 5)
          .toString(),
      ).toBe("%PDF-");
    }

    const stranger = await rig();
    await refused(send(stranger.headers, "GET", `/v1/me/inspections/${saved.id}`), 404, "not-found");
    await refused(send(me.headers, "GET", "/v1/maintenance/inspections"), 403, "insufficient_scope");
  });

  it("is saved once however often it is sent, even at once and changed", async () => {
    const me = await rig();
    const body = report(me.truck.id, {
      truck: {
        items: answers("truck", ["horn"]),
        defects: [{ itemKey: "horn", description: "No horn" }],
      },
    });
    const both = await Promise.all([1, 2].map(() => send(me.headers, "POST", "/v1/me/inspections", body)));
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    const again = await file(me.headers, { ...body, notes: "changed" }, 200);
    expect(again.notes).toBeNull();
    expect((await form(me.headers)).units[0].openDefects).toHaveLength(1);
  });

  it("refuses one that leaves something out or covers what the driver never had", async () => {
    const me = await rig();
    const post = (more: Record<string, unknown>) =>
      send(me.headers, "POST", "/v1/me/inspections", report(me.truck.id, more));
    await refused(post({ truck: { items: answers("truck").slice(1) } }), 400, "validation");
    await refused(post({ truck: { items: answers("truck", ["horn"]) } }), 400, "validation");
    await refused(
      post({ truck: { items: answers("truck"), defects: [{ itemKey: "horn", description: "x" }] } }),
      400,
      "validation",
    );
    await refused(
      post({ truck: { items: [...answers("truck"), { key: "wings", result: "ok" }] } }),
      400,
      "validation",
    );
    await refused(post({ truck: undefined }), 400, "validation");
    await refused(post({ inspectedAt: new Date(Date.now() + HOUR).toISOString() }), 400, "validation");
    await refused(
      post({ inspectedAt: new Date(Date.now() - 31 * 24 * HOUR).toISOString() }),
      400,
      "validation",
    );
    await refused(post({ driverId: randomUUID() }), 422, "link-unavailable");
    const other = await newTrailer();
    await refused(
      post({ trailers: [{ trailerId: other.id, items: answers("trailer") }] }),
      422,
      "link-unavailable",
    );
    const elsewhere = await rig();
    await refused(
      send(me.headers, "POST", "/v1/me/inspections", report(elsewhere.truck.id)),
      422,
      "link-unavailable",
    );
    await refused(send(owner, "POST", "/v1/me/inspections", report(me.truck.id)), 409, "not-a-driver");
  });
});

describe("without signal", () => {
  it("takes a report for a trailer dropped before, and one hooked after, it was signed", async () => {
    const me = await rig();
    const next = await newTrailer();
    await hook(me.headers, [next.id]);
    await t.db
      .update(truckSeat)
      .set({ seatedAt: new Date(Date.now() - 70 * HOUR) })
      .where(eq(truckSeat.driverId, me.driver.id));
    await t.db
      .update(trailerHitch)
      .set({ hookedAt: new Date(Date.now() - 9 * HOUR), droppedAt: new Date(Date.now() - 6 * HOUR) })
      .where(eq(trailerHitch.trailerId, me.trailer.id));
    await file(
      me.headers,
      report(me.truck.id, {
        inspectedAt: new Date(Date.now() - 5 * HOUR).toISOString(),
        trailers: [me.trailer.id, next.id].map((trailerId) => ({ trailerId, items: answers("trailer") })),
      }),
    );
    // Off the truck more than a day before: not theirs.
    await t.db
      .update(trailerHitch)
      .set({ hookedAt: new Date(Date.now() - 60 * HOUR), droppedAt: new Date(Date.now() - 50 * HOUR) })
      .where(eq(trailerHitch.trailerId, me.trailer.id));
    await refused(
      send(
        me.headers,
        "POST",
        "/v1/me/inspections",
        report(me.truck.id, {
          trailers: [{ trailerId: me.trailer.id, items: answers("trailer") }],
        }),
      ),
      422,
      "link-unavailable",
    );
  });

  it("takes a report from a driver moved off the truck meanwhile", async () => {
    const me = await rig();
    const signed = new Date().toISOString();
    await seat(me.truck.id, []);
    const saved = await file(me.headers, report(me.truck.id, { inspectedAt: signed }));
    expect(saved.driverIds).toEqual([me.driver.id]);
    await t.db
      .update(truckSeat)
      .set({ seatedAt: new Date(Date.now() - 60 * HOUR), unseatedAt: new Date(Date.now() - 50 * HOUR) })
      .where(eq(truckSeat.driverId, me.driver.id));
    await refused(
      send(me.headers, "POST", "/v1/me/inspections", report(me.truck.id)),
      422,
      "link-unavailable",
    );
  });

  it("does not bring back a defect repaired after the driver signed", async () => {
    const me = await rig();
    const d = await ok(
      send(me.headers, "POST", "/v1/me/defects", {
        truckId: me.truck.id,
        category: "brakes",
        description: "Pulls left",
      }),
      201,
    );
    const inspectedAt = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 5));
    await ok(send(owner, "POST", `/v1/maintenance/defects/${d.id}/close`, { note: "Adjusted" }));
    const late = await file(
      me.headers,
      report(me.truck.id, {
        inspectedAt,
        truck: { items: answers("truck"), defects: [{ defectId: d.id, unsafe: true }] },
      }),
    );
    expect(late.units[0].defects[0]).toMatchObject({ defectId: d.id, seenAgain: true, status: "resolved" });
    expect(await isOut("trucks", me.truck.id)).toBe(false);
  });

  it("keeps an item the company took off its list since", async () => {
    const me = await rig();
    const patch = (body: unknown) => send(owner, "PATCH", "/v1/maintenance/inspections/checklist", body);
    const added = await ok(patch({ truck: [{ label: "Fridge clean" }], askPreTrip: false }));
    expect(added).toMatchObject({ askPreTrip: false, askPostTrip: true });
    expect(added.standard.truck).toHaveLength(STANDARD_ITEMS.truck.length);
    const key = added.truck[0].key;
    expect((await form(me.headers)).items.truck.at(-1)).toMatchObject({ key, required: false });
    await refused(patch({ truck: [{ key: "own_nope", label: "x" }] }), 400, "validation");
    const changed = await ok(patch({ truck: [{ label: "Straps", category: "body" }] }));
    expect(changed.truck).toHaveLength(1);

    const saved = await file(
      me.headers,
      report(me.truck.id, { truck: { items: [...answers("truck"), { key, result: "ok" }] } }),
    );
    const byLabel = (label: string) => saved.units[0].items.find((i: Any) => i.label === label);
    expect(byLabel("Fridge clean").result).toBe("ok");
    expect(byLabel("Straps").result).toBe("not_answered");
    await ok(patch({ truck: [], askPreTrip: true }));
  });
});

describe("repairs and the next driver", () => {
  it("asks the next driver to sign once each defect is certified, for what they still have", async () => {
    const first = await rig();
    const saved = await file(
      first.headers,
      report(first.truck.id, {
        truck: {
          items: answers("truck", ["wipers", "mirrors"]),
          defects: [
            { itemKey: "wipers", description: "Torn blade" },
            { itemKey: "mirrors", description: "Cracked" },
          ],
        },
        trailers: [
          {
            trailerId: first.trailer.id,
            items: answers("trailer", ["lights"]),
            defects: [{ itemKey: "lights", description: "No brake light" }],
          },
        ],
      }),
    );
    const [wipers, mirrors] = saved.units[0].defects.map((d: Any) => d.defectId);
    const next = await newDriver();
    await seat(first.truck.id, [next.driver.id]);
    await hook(next.headers, []);
    const due = await form(next.headers);
    expect(due.toReview.map((r: Any) => r.id)).toEqual([saved.id]);
    expect(due.units[0].openDefects).toHaveLength(2);

    const review = (body: Record<string, unknown> = {}) =>
      ok(
        send(next.headers, "POST", `/v1/me/inspections/${saved.id}/review`, {
          signedName: "Sam Next",
          ...body,
        }),
      );
    // Before anything is certified: kept as that, and asked for again.
    const early = await review();
    expect(early.units[0].reviews).toMatchObject([
      {
        driverId: next.driver.id,
        name: "Sam Next",
        certified: false,
        uncertifiedDefectIds: [wipers, mirrors],
      },
    ]);
    expect(early.units[1].reviews).toEqual([]);
    expect((await review()).units[0].reviews).toHaveLength(1);
    const seen = await ok(send(owner, "GET", `/v1/maintenance/defects/${wipers}`));
    expect(seen.acknowledgements).toMatchObject([{ driverId: next.driver.id }]);

    const readAt = new Date().toISOString();
    const job = await ok(
      send(owner, "POST", "/v1/maintenance", {
        truckId: first.truck.id,
        category: "repair",
        description: "Wipers",
        vendor: "Main St Truck Repair",
        defectIds: [wipers],
      }),
      201,
    );
    await ok(send(owner, "POST", `/v1/maintenance/${job.id}/complete`, {}));
    await ok(send(owner, "POST", `/v1/maintenance/defects/${mirrors}/close`, { note: "Glass is whole" }));
    const certified = await ok(send(next.headers, "GET", `/v1/me/inspections/${saved.id}`));
    expect(certified.units[0].defects).toMatchObject([
      { certification: { resolution: "repaired", vendor: "Main St Truck Repair", maintenanceId: job.id } },
      { certification: { resolution: "no_repair_needed", note: "Glass is whole" } },
    ]);
    expect(certified.units[0].awaitsReview).toBe(true);

    // Signed from a copy read before the repairs: they were not seen.
    expect((await review({ readAt })).units[0].awaitsReview).toBe(true);
    const done = await review();
    expect(done.units[0]).toMatchObject({ awaitsReview: false });
    expect(done.units[0].reviews.at(-1)).toMatchObject({ certified: true, uncertifiedDefectIds: [] });
    expect(done.units[1].awaitsReview).toBe(true);
    expect((await form(next.headers)).toReview).toEqual([]);

    // Repaired again after the job was reopened: signed for again.
    await ok(send(owner, "POST", `/v1/maintenance/${job.id}/reopen`));
    expect((await form(next.headers)).toReview).toHaveLength(1);

    // The first driver no longer has either.
    await refused(
      send(first.headers, "POST", `/v1/me/inspections/${saved.id}/review`, { signedName: "Pat" }),
      404,
      "not-found",
    );
  });

  it("waits only on the last report that lists a defect on each unit", async () => {
    const me = await rig();
    const faulty = (kind: "truck" | "trailer") => ({
      items: answers(kind, ["lights"]),
      defects: [{ itemKey: "lights", description: "Out" }],
    });
    const at = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
    const first = await file(
      me.headers,
      report(me.truck.id, {
        inspectedAt: at(3),
        truck: faulty("truck"),
        trailers: [{ trailerId: me.trailer.id, ...faulty("trailer") }],
      }),
    );
    // Nothing wrong with it: takes no report's place.
    await file(me.headers, report(me.truck.id, { inspectedAt: at(2) }));
    const waits = async (id: string) =>
      (await ok(send(owner, "GET", `/v1/maintenance/inspections/${id}`))).units.map(
        (u: Any) => u.awaitsReview,
      );
    const listed = async (waiting: boolean) =>
      (
        await ok(
          send(owner, "GET", `/v1/maintenance/inspections?truckId=${me.truck.id}&awaitsReview=${waiting}`),
        )
      ).items.map((r: Any) => r.id);
    expect(await waits(first.id)).toEqual([true, true]);

    const second = await file(
      me.headers,
      report(me.truck.id, { inspectedAt: at(1), truck: faulty("truck") }),
    );
    expect(await waits(first.id)).toEqual([false, true]);
    expect(await waits(second.id)).toEqual([true]);
    // Signed before the second, and only now sent.
    const late = await file(
      me.headers,
      report(me.truck.id, { inspectedAt: at(1.5), truck: faulty("truck") }),
    );
    expect(await waits(late.id)).toEqual([false]);
    expect(await waits(second.id)).toEqual([true]);
    expect(await listed(true)).toEqual([second.id, first.id]);
    expect(await listed(false)).toHaveLength(2);
    expect((await form(me.headers)).toReview.map((r: Any) => r.id).sort()).toEqual(
      [first.id, second.id].sort(),
    );

    const close = (d: Any) =>
      ok(send(owner, "POST", `/v1/maintenance/defects/${d.defectId}/close`, { note: "Fixed" }));
    await close(second.units[0].defects[0]);
    expect(await listed(true)).toEqual([second.id, first.id]);
    await ok(send(me.headers, "POST", `/v1/me/inspections/${second.id}/review`, { signedName: "Pat" }));
    expect(await waits(second.id)).toEqual([false]);
    expect(await listed(true)).toEqual([first.id]);
    const onTrailer = async () =>
      (
        await ok(
          send(owner, "GET", `/v1/maintenance/inspections?trailerId=${me.trailer.id}&awaitsReview=true`),
        )
      ).items;
    expect(await onTrailer()).toHaveLength(1);
    await close(first.units[1].defects[0]);
    await ok(send(me.headers, "POST", `/v1/me/inspections/${first.id}/review`, { signedName: "Pat" }));
    // The truck's older defect is still open; the trailer asked about waits for nobody.
    expect(await onTrailer()).toEqual([]);
  });

  it("shows the next driver the photo of a defect, sent after the report", async () => {
    const me = await rig();
    const saved = await file(
      me.headers,
      report(me.truck.id, {
        truck: {
          items: answers("truck", ["wheels"]),
          defects: [{ itemKey: "wheels", description: "Crack" }],
        },
      }),
    );
    const { defectId } = saved.units[0].defects[0];
    const body = new FormData();
    body.set("metadata", JSON.stringify({ type: "photo", links: [{ kind: "defect", id: defectId }] }));
    body.append("page", new Blob([JPEG]), "wheel.jpg");
    const photo = await ok(
      t.app.request("/v1/documents", { method: "POST", headers: me.headers, body }),
      201,
    );
    const next = await newDriver();
    await refused(send(next.headers, "GET", `/v1/documents/${photo.id}`), 404, "not-found");
    await seat(me.truck.id, [next.driver.id]);
    const [seen] = (await form(next.headers)).toReview;
    expect(seen.units[0].defects[0].documentIds).toEqual([photo.id]);
    await ok(send(next.headers, "GET", `/v1/documents/${photo.id}`));
  });

  it("opens a repair that did not hold again, and lets a known defect get worse", async () => {
    const me = await rig();
    const one = async (body: Record<string, unknown>) =>
      (await file(me.headers, report(me.truck.id, { truck: { items: answers("truck"), ...body } }))).units[0]
        .defects[0];
    const d = await ok(
      send(me.headers, "POST", "/v1/me/defects", {
        truckId: me.truck.id,
        category: "tires",
        description: "Slow leak",
      }),
      201,
    );
    const still = await one({ defects: [{ defectId: d.id }] });
    expect(still).toMatchObject({ defectId: d.id, seenAgain: true, unsafe: false });
    expect((await form(me.headers)).units[0].openDefects).toHaveLength(1);
    expect(await one({ defects: [{ defectId: d.id, unsafe: true }] })).toMatchObject({ unsafe: true });
    expect(await isOut("trucks", me.truck.id)).toBe(true);
    await ok(send(owner, "POST", `/v1/maintenance/defects/${d.id}/close`, { note: "Plugged" }));
    expect(await isOut("trucks", me.truck.id)).toBe(false);

    const back = await one({ defects: [{ defectId: d.id, unsafe: true }] });
    expect(back.defectId).not.toBe(d.id);
    expect(back.description).toBe("Still there: Slow leak");
    const again = await ok(send(owner, "GET", `/v1/maintenance/defects/${back.defectId}`));
    expect(again).toMatchObject({ repeatOfId: d.id, category: "tires", status: "open" });
    expect(await isOut("trucks", me.truck.id)).toBe(true);
    const other = await rig();
    await refused(
      send(
        other.headers,
        "POST",
        "/v1/me/inspections",
        report(other.truck.id, { truck: { items: answers("truck"), defects: [{ defectId: d.id }] } }),
      ),
      422,
      "link-unavailable",
    );
  });

  it("keeps a unit out of service until its last unsafe defect is dealt with", async () => {
    const me = await rig();
    const saved = await file(
      me.headers,
      report(me.truck.id, {
        truck: {
          items: answers("truck", ["tires", "steering", "horn"]),
          defects: [
            { itemKey: "tires", description: "Bald steer", unsafe: true },
            { itemKey: "steering", description: "Loose", unsafe: true },
            { itemKey: "horn", description: "Dead", unsafe: true },
          ],
        },
      }),
    );
    const [tires, steering, horn] = saved.units[0].defects.map((d: Any) => d.defectId);
    await ok(send(owner, "POST", `/v1/maintenance/defects/${tires}/close`, { note: "Replaced" }));
    const held = await ok(send(owner, "GET", `/v1/trucks/${me.truck.id}`));
    expect(held).toMatchObject({ outOfService: true, outOfServiceReason: "Defect: Loose" });
    const job = await ok(
      send(owner, "POST", "/v1/maintenance", {
        truckId: me.truck.id,
        category: "repair",
        description: "Steering and horn",
        defectIds: [steering, horn],
      }),
      201,
    );
    await ok(send(owner, "POST", `/v1/maintenance/${job.id}/complete`, {}));
    expect(await isOut("trucks", me.truck.id)).toBe(false);
  });
});

describe("what must not get past", () => {
  const known = (defectId: string, unsafe = true) => ({
    truck: { items: answers("truck"), defects: [{ defectId, unsafe }] },
  });
  const unsafeOn = async (me: { headers: H; truck: Rec }, description = "Bald"): Promise<string> =>
    (
      await file(
        me.headers,
        report(me.truck.id, {
          truck: {
            items: answers("truck", ["tires"]),
            defects: [{ itemKey: "tires", description, unsafe: true }],
          },
        }),
      )
    ).units[0].defects[0].defectId;

  it("keeps a former driver off what the next one hooked, and off days before their seat", async () => {
    const first = await rig();
    await refused(
      send(
        first.headers,
        "POST",
        "/v1/me/inspections",
        report(first.truck.id, { inspectedAt: new Date(Date.now() - 20 * 24 * HOUR).toISOString() }),
      ),
      422,
      "link-unavailable",
    );
    const next = await newDriver();
    await seat(first.truck.id, [next.driver.id]);
    const theirs = await newTrailer();
    await hook(next.headers, [theirs.id]);
    const body = report(first.truck.id, { trailers: [{ trailerId: theirs.id, items: answers("trailer") }] });
    await refused(send(first.headers, "POST", "/v1/me/inspections", body), 422, "link-unavailable");
    // On the trailer alone: the truck the first driver did have.
    const saved = await file(next.headers, {
      ...body,
      truck: undefined,
      trailers: [
        {
          trailerId: theirs.id,
          items: answers("trailer", ["tires"]),
          defects: [{ itemKey: "tires", description: "Worn" }],
        },
      ],
    });
    await refused(
      send(first.headers, "POST", `/v1/me/inspections/${saved.id}/review`, { signedName: "Pat" }),
      404,
      "not-found",
    );
  });

  it("takes a unit out again when a driver finds it unsafe after the office put it back", async () => {
    const me = await rig();
    const d = await unsafeOn(me);
    await ok(send(owner, "PATCH", `/v1/trucks/${me.truck.id}`, { outOfService: false }));
    // Still there, and the driver does not say it can't be driven.
    await file(me.headers, report(me.truck.id, known(d, false)));
    expect(await isOut("trucks", me.truck.id)).toBe(false);
    const said = await file(me.headers, report(me.truck.id, known(d)));
    expect(await isOut("trucks", me.truck.id)).toBe(true);
    // The office is told of it, as a job queued with the report.
    const told = await t.db.select().from(job).where(eq(job.kind, "notifications.fanout"));
    expect(told.map((x) => (x.payload as Any).entity.id)).toContain(said.id);
  });

  it("holds a unit for an old unsafe defect when a later one is dealt with", async () => {
    const me = await rig();
    const old = await unsafeOn(me, "Old one");
    await ok(send(owner, "PATCH", `/v1/trucks/${me.truck.id}`, { outOfService: false }));
    const later = await unsafeOn(me, "Later one");
    await ok(send(owner, "POST", `/v1/maintenance/defects/${later}/close`, { note: "Fine" }));
    expect(await ok(send(owner, "GET", `/v1/trucks/${me.truck.id}`))).toMatchObject({
      outOfService: true,
      outOfServiceReason: "Defect: Old one",
    });
    await ok(send(owner, "POST", `/v1/maintenance/defects/${old}/close`, { note: "Fine" }));
    expect(await isOut("trucks", me.truck.id)).toBe(false);
  });

  it("restores an archived truck out of service when a late report found it unsafe", async () => {
    const me = await rig();
    await hook(me.headers, []);
    await seat(me.truck.id, []);
    await ok(send(owner, "PATCH", `/v1/trucks/${me.truck.id}`, { archived: true }));
    await unsafeOn(me);
    await ok(send(owner, "PATCH", `/v1/trucks/${me.truck.id}`, { archived: false }));
    expect(await isOut("trucks", me.truck.id)).toBe(true);
  });

  it("opens one repeat however often the repaired defect is named", async () => {
    const me = await rig();
    const d = await unsafeOn(me);
    await ok(send(owner, "POST", `/v1/maintenance/defects/${d}/close`, { note: "Fine" }));
    const listed = async (defects: unknown[]) =>
      (await file(me.headers, report(me.truck.id, { truck: { items: answers("truck"), defects } }))).units[0]
        .defects;
    const [back] = await listed([{ defectId: d }]);
    const [same] = await listed([{ defectId: d }]);
    expect(same.defectId).toBe(back.defectId);
    const both = await listed([{ defectId: d }, { defectId: back.defectId, unsafe: true }]);
    expect(both).toHaveLength(1);
    expect(both[0]).toMatchObject({ defectId: back.defectId, unsafe: true });
    expect((await form(me.headers)).units[0].openDefects).toHaveLength(1);
  });

  it("saves a signed report whose photo is gone or whose clock was set right", async () => {
    const me = await rig();
    const saved = await file(
      me.headers,
      report(me.truck.id, {
        startedAt: new Date(Date.now() + HOUR).toISOString(),
        truck: {
          items: answers("truck", ["horn"]),
          defects: [{ itemKey: "horn", description: "Dead", documentIds: [randomUUID()] }],
        },
      }),
    );
    expect(saved.startedAt).toBeNull();
    const defect = await ok(
      send(owner, "GET", `/v1/maintenance/defects/${saved.units[0].defects[0].defectId}`),
    );
    expect(defect.documentIds).toEqual([]);
    // A phone a minute behind signs a review.
    const reviewed = await ok(
      send(me.headers, "POST", `/v1/me/inspections/${saved.id}/review`, {
        signedName: "Pat",
        reviewedAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    );
    expect(reviewed.units[0].reviews).toHaveLength(1);
  });

  it("keeps the words answered, and an item retired after many others", async () => {
    const me = await rig();
    const patch = (truck: unknown[]) =>
      ok(send(owner, "PATCH", "/v1/maintenance/inspections/checklist", { truck }));
    for (let i = 0; i < 7; i += 1) {
      await patch(Array.from({ length: 30 }, (_, k) => ({ label: `Item ${i}-${k}` })));
    }
    const { key } = (await patch([{ label: "Chains on board" }])).truck[0];
    const [renamed] = (await patch([{ key, label: "Extinguisher charged" }])).truck;
    expect(renamed.key).not.toBe(key);
    const saved = await file(
      me.headers,
      report(me.truck.id, { truck: { items: [...answers("truck"), { key, result: "ok" }] } }),
    );
    expect(saved.units[0].items.find((i: Any) => i.key === key)).toMatchObject({
      label: "Chains on board",
      result: "ok",
    });
    await patch([]);
  });

  it("takes a photo of a known defect from the driver who signed for it", async () => {
    const me = await rig();
    const d = await ok(
      send(owner, "POST", "/v1/me/defects", {
        truckId: me.truck.id,
        category: "tires",
        description: "Cut sidewall",
      }),
      201,
    );
    const upload = () => {
      const body = new FormData();
      body.set("metadata", JSON.stringify({ type: "photo", links: [{ kind: "defect", id: d.id }] }));
      body.append("page", new Blob([JPEG]), "cut.jpg");
      return t.app.request("/v1/documents", { method: "POST", headers: me.headers, body });
    };
    expect((await upload()).status).toBe(403);
    await file(me.headers, report(me.truck.id, known(d.id, false)));
    await ok(upload(), 201);
  });
});

describe("the truck's tablet", () => {
  it("signs for a driver seated in the truck, and only while the company lets it", async () => {
    const me = await rig();
    const enrolled = await enrol(t, owner, { truckId: me.truck.id, name: "Cab tablet" });
    const tablet = (await unlock(t.app, enrolled.device.id, enrolled.secret)).headers;
    const body = report(me.truck.id, {
      kind: "pre_trip",
      truck: { items: answers("truck", ["horn"]), defects: [{ itemKey: "horn", description: "Weak" }] },
    });
    await refused(send(tablet, "POST", "/v1/me/inspections", body), 400, "validation");
    const outsider = await newDriver();
    await refused(
      send(tablet, "POST", "/v1/me/inspections", { ...body, driverId: outsider.driver.id }),
      422,
      "link-unavailable",
    );
    const saved = await file(tablet, { ...body, driverId: me.driver.id });
    expect(saved.signature).toMatchObject({ viaTablet: true, driverId: me.driver.id });
    // It is the driver's own report on their phone too.
    expect((await ok(send(me.headers, "GET", "/v1/me/inspections"))).items).toHaveLength(1);

    const versions = async () => (await ok(send(tablet, "GET", "/v1/me/changes"))).equipment;
    const before = await versions();
    await ok(
      send(owner, "POST", `/v1/maintenance/defects/${saved.units[0].defects[0].defectId}/close`, {
        note: "Loud enough",
      }),
    );
    const certified = await versions();
    expect(certified).not.toBe(before);
    await ok(send(me.headers, "POST", `/v1/me/inspections/${saved.id}/review`, { signedName: "Pat" }));
    expect(await versions()).not.toBe(certified);

    const settings = (patch: unknown) =>
      ok(send(owner, "PATCH", `/v1/trucks/${me.truck.id}/tablet-settings`, patch));
    await settings({ inspections: false });
    await refused(send(tablet, "GET", "/v1/me/inspections/form"), 403, "tablet-feature-off");
    await refused(
      send(tablet, "POST", "/v1/me/inspections", { ...body, driverId: me.driver.id }),
      403,
      "tablet-feature-off",
    );
    await settings({ inspections: true, defects: false });
    await ok(send(tablet, "GET", "/v1/me/inspections/form"));
    await refused(
      send(tablet, "POST", "/v1/me/defects", {
        truckId: me.truck.id,
        category: "tires",
        description: "Worn",
      }),
      403,
      "tablet-feature-off",
    );
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/maintenance/inspections");
  await expectPages(t.app, owner, "/v1/maintenance/inspections?awaitsReview=true", 0);
  await expectPages(t.app, owner, "/v1/maintenance/inspections?withDefects=true");
  await expectPages(t.app, owner, "/v1/maintenance/defects");
});
