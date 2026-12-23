import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq, isNotNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as s from "../../src/db/schema/index.js";
import { fsBlobStore } from "../../src/documents/blobStore.js";
import { runInTenant } from "../../src/tenancy/context.js";
import { createTenant } from "../../src/tenancy/store.js";
import { loadDeliveredAt } from "../../src/trips/coverage.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// test/fixtures/v2-export is what packages/v2-export wrote from the database of
// a real v2.10.0 server filled with made-up data through its API. Miles were
// put in by hand: v2 gets them from a routing service.
const EXPORT = fileURLToPath(new URL("../fixtures/v2-export", import.meta.url));

let t: TestApp;
let store: string;
const run = (argv: string[]) => cli(t, ["v2", ...argv], { env: { DOCUMENT_STORE_PATH: store } });

beforeAll(async () => {
  t = await testApp();
  store = mkdtempSync(join(tmpdir(), "v2-docs-"));
});
afterAll(async () => {
  await t.stop();
});

type Rec = Record<string, unknown>;
// An export with some tables' rows changed.
function altered(change: (tables: Record<string, Rec[]>) => void): string {
  const dir = mkdtempSync(join(tmpdir(), "v2-export-"));
  cpSync(EXPORT, dir, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  const tables: Record<string, Rec[]> = {};
  for (const name of Object.keys(manifest.tables)) {
    tables[name] = readFileSync(join(dir, `${name}.ndjson`), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }
  change(tables);
  for (const [name, rows] of Object.entries(tables)) {
    const text = rows.map((r) => `${JSON.stringify(r)}\n`).join("");
    writeFileSync(join(dir, `${name}.ndjson`), text);
    Object.assign(manifest.tables[name], {
      rows: rows.length,
      sha256: createHash("sha256").update(text).digest("hex"),
    });
  }
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  return dir;
}

const rowCounts = async () => {
  const out: Record<string, number> = {};
  for (const table of [
    "load",
    "trip",
    "facility",
    "invoice",
    "document",
    "job",
    "events",
    "v2_import_record",
    "principal",
    "blob",
  ]) {
    const r = await t.db.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(table)}`);
    out[table] = r.rows[0]?.n ?? -1;
  }
  return out;
};

describe("v2 import", () => {
  it("tries everything and saves nothing on a trial run", async () => {
    const before = await rowCounts();
    const { result, rows } = await auditDuring(t, () => run(["import", EXPORT, "--dry-run"]));
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("TRIAL RUN");
    expect(result.stdout).toContain("An import needs --pay-from");
    expect(result.stdout).toContain(
      "olliefms user add --username dan --role dispatcher --name 'Dan O'\\''Dispatch' --email 'dan@prairie.example'",
    );
    expect(await rowCounts()).toEqual(before);
    expect(rows).toEqual([]);
    const kept = [];
    for await (const f of fsBlobStore(store).list()) kept.push(f);
    expect(kept).toEqual([]);
  });

  it("asks which old pay v3 still owes before it imports", async () => {
    const r = await run(["import", EXPORT]);
    expect(r.code).toBe(4);
    expect(r.stderr).toContain("--pay-from");
    expect((await rowCounts()).load).toBe(0);
  });

  it("imports the records, the money as it was, and the files", async () => {
    const events = (await rowCounts()).events;
    const { result, rows } = await auditDuring(t, () =>
      run(["import", EXPORT, "--pay-from", "all", "--json"]),
    );
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const out = result.json();
    for (const total of out.totals) expect(total.v3).toBe(total.v2);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ command: "v2 import", result: "ok", detail: { loads: 8, trips: 5 } });
    // Nothing is announced.
    expect((await rowCounts()).events).toBe(events);

    const loads = new Map((await t.db.select().from(s.load)).map((l) => [l.loadNumber, l]));
    expect([...loads.values()].map((l) => [l.loadNumber, l.status, l.cancelReason]).sort()).toEqual([
      ["1001", "invoiced", null],
      ["1002", "invoiced", null],
      ["1003", "open", null],
      ["1004", "open", null],
      ["1005", "cancelled", "tonu"],
      ["1006", "cancelled", "other"],
      ["1008", "open", null],
      ["G-1", "open", null],
    ]);
    // v2 showed drivers neither kind of note.
    expect(loads.get("1001")).toMatchObject({
      specialInstructions: null,
      notes: "Call ahead\n\nSlow payer",
      tags: ["hot"],
    });

    const invoices = await t.db.select().from(s.invoice).orderBy(s.invoice.invoiceNumber);
    expect(invoices.map((i) => [i.invoiceNumber, i.status, i.total, i.balance, i.invoicedOn])).toEqual([
      ["INV-77", "paid", "1710.75", "0.00", "2026-09-03"],
      ["INV-78", "issued", "900.00", "900.00", "2026-09-04"],
    ]);
    const lines = await t.db.select().from(s.invoiceLine);
    expect(lines.map((l) => l.type).sort()).toEqual(["fuel_surcharge", "linehaul", "linehaul"]);

    const trips = await t.db.select().from(s.trip).orderBy(s.trip.tripNumber);
    expect(trips.map((x) => x.status)).toEqual([
      "completed",
      "completed",
      "completed",
      "dispatched",
      "cancelled",
    ]);
    const stops = await t.db
      .select()
      .from(s.tripStop)
      .where(eq(s.tripStop.tripId, trips[0]?.id as string));
    expect(stops.every((x) => x.loadStopId !== null)).toBe(true);
    expect(stops[0]?.actualArrival?.toISOString()).toBe("2026-09-01T12:50:00.000Z");

    // Each driver's settled pay is what v2 froze, on a paid statement.
    const v2 = readFileSync(join(EXPORT, "trips.ndjson"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const frozen = v2
      .filter((x) => x.settlement_ref)
      .map((x) => JSON.parse(x.driver_pay_snapshot).total_pay.toFixed(2));
    const statements = await t.db.select().from(s.settlement);
    expect(statements.map((x) => x.netPay).sort()).toEqual(frozen.sort());
    expect(statements.every((x) => x.status === "paid" && x.periodStart === "2026-08-30")).toBe(true);
    expect(statements.map((x) => x.settlementNumber).sort()).toEqual(["WK36", "WK36 (Sam Okafor)"]);

    const kept = [];
    for await (const f of fsBlobStore(store).list()) kept.push(f.sha256);
    const docs = await t.db.select().from(s.document);
    // The text file is a PDF now.
    expect(docs.map((d) => [d.title, d.type]).sort()).toEqual([
      ["POD 1001.pdf", "pod"],
      ["dock map.pdf", "other"],
      ["memo about driver.pdf", "invoice_backup"],
      ["notes.txt", "invoice_backup"],
      ["ratecon-1001.pdf", "rate_confirmation"],
      ["truck photo.png", "invoice_backup"],
    ]);
    expect(kept).toHaveLength(6);
    expect(out.issues.filter((i: Rec) => i.code === "text_file").map((i: Rec) => i.record)).toEqual([
      "notes.txt",
    ]);
    // Nobody from v2 can sign in.
    const people = await t.db.select().from(s.principal).where(eq(s.principal.issuer, "unlinked"));
    expect(people.length).toBeGreaterThan(0);
    expect(people.every((p) => p.status === "disabled")).toBe(true);
  });

  it("shows an original record by its v2 id and its v3 id", async () => {
    const [l] = await t.db.select().from(s.load).where(eq(s.load.loadNumber, "1001"));
    const byV3 = (await run(["show", l?.id as string, "--json"])).json();
    expect(byV3.records[0].record.customer_name).toBe("Acme Brokerage, Inc.");
    expect(byV3.history.map((h: Rec) => h.event_type)).toContain("load.settled");
    const byV2 = (await run(["show", byV3.records[0].v2Id, "--json"])).json();
    expect(byV2.records).toEqual(byV3.records);
    expect((await run(["show", "00000000-0000-4000-8000-000000000000"])).code).toBe(3);
  });

  it("serves the imported records through the API, and new work follows on from them", async () => {
    await createUser(t, { username: "v2-owner", password: "correct horse battery", roles: ["owner"] });
    const { headers } = await accessTokenFor(t, "v2-owner");
    const get = async (path: string) => {
      const r = await t.app.request(path, { headers });
      expect(r.status, `${path} ${await r.clone().text()}`).toBe(200);
      return (await r.json()) as Rec;
    };
    for (const kind of [
      "terminals",
      "facilities",
      "customers",
      "drivers",
      "trucks",
      "trailers",
      "loads",
      "trips",
      "invoices",
      "settlements",
      "expenses",
      "documents",
      "maintenance",
    ]) {
      const page = await get(`/v1/${kind}`);
      const items = Object.values(page).find(Array.isArray) as Rec[];
      expect(items.length, kind).toBeGreaterThan(0);
      for (const item of items) await get(`/v1/${kind}/${item.id}`);
    }
    await get("/v1/attention");
    const [load] = await t.db.select().from(s.load).where(eq(s.load.loadNumber, "1008"));
    const [stop] = await t.db
      .select()
      .from(s.loadStop)
      .where(eq(s.loadStop.loadId, load?.id as string));
    const r = await t.app.request("/v1/trips", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ stops: [{ loadStopId: stop?.id }] }),
    });
    expect(r.status, await r.clone().text()).toBe(201);
    const made = (await r.json()) as Rec;
    const numbers = (await t.db.select().from(s.trip)).map((x) => x.tripNumber);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(made.tripNumber).toBe("TR-2026-0001");
    await t.db.delete(s.tripStop).where(eq(s.tripStop.tripId, made.id as string));
    await t.db.delete(s.trip).where(eq(s.trip.id, made.id as string));
  });

  it("imports again only when told to, and to the same records", async () => {
    const again = await run(["import", EXPORT, "--pay-from", "all"]);
    expect(again.code).toBe(4);
    expect(again.stderr).toContain("--replace");
    const before = await t.db.select().from(s.trip).orderBy(s.trip.id);
    // Times the import itself gives are later the second time; what v2 said is not.
    const r = await run(["import", EXPORT, "--pay-from", "all", "--replace"]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(await t.db.select().from(s.trip).orderBy(s.trip.id)).toEqual(before);
  });

  it("does not throw away work done in v3 since", async () => {
    await t.db.update(s.load).set({ notes: "edited in v3" }).where(eq(s.load.loadNumber, "1003"));
    const changed = await run(["import", EXPORT, "--pay-from", "all", "--replace"]);
    expect(changed.code).toBe(4);
    expect(changed.stderr).toContain("1 in load");
    const trial = await run(["import", EXPORT, "--replace", "--discard-changes", "--dry-run"]);
    expect(trial.code).toBe(0);
    const [kept] = await t.db.select().from(s.load).where(eq(s.load.loadNumber, "1003"));
    expect(kept?.notes).toBe("edited in v3");
    expect((await run(["import", EXPORT, "--pay-from", "none", "--replace", "--discard-changes"])).code).toBe(
      0,
    );

    const [customer] = await t.db.select().from(s.customer).limit(1);
    const [added] = await t.db
      .insert(s.customer)
      .values({ name: "New in v3", createdBy: customer?.createdBy as string })
      .returning();
    const refused = await run(["import", EXPORT, "--pay-from", "all", "--replace", "--discard-changes"]);
    expect(refused.code).toBe(4);
    expect(refused.stderr).toContain("1 in customer");
    await t.db.delete(s.customer).where(eq(s.customer.id, added?.id as string));
  });

  it("marks old unsettled pay as paid before v3, at nothing", async () => {
    const closing = (await t.db.select().from(s.settlement)).filter((x) =>
      x.settlementNumber?.startsWith("V2-CLOSING"),
    );
    expect(closing.length).toBeGreaterThan(0);
    expect(closing.every((x) => x.netPay === "0.00" && x.status === "paid")).toBe(true);
    const lines = await t.db.select().from(s.settlementLine);
    const trips = await t.db.select().from(s.trip);
    for (const x of trips.filter((y) => y.status === "completed" || y.status === "cancelled")) {
      expect(lines.filter((l) => l.tripId === x.id)).toHaveLength(1);
    }
  });

  it("refuses an export that was altered or cut short", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-broken-"));
    cpSync(EXPORT, dir, { recursive: true });
    writeFileSync(
      join(dir, "loads.ndjson"),
      readFileSync(join(dir, "loads.ndjson"), "utf8").split("\n").slice(1).join("\n"),
    );
    const r = await run(["import", dir, "--dry-run", "--replace"]);
    expect(r.code).toBe(4);
    expect(r.stderr).toContain("loads");
  });
});

// The report's codes, and the rows of one company's import.
async function importInto(slug: string, change: (x: Record<string, Rec[]>) => void, payFrom = "all") {
  await createTenant(t.db, { slug, name: slug });
  const r = await run(["import", altered(change), "--pay-from", payFrom, "--json", "--tenant", slug]);
  expect(r.stderr).toBe("");
  const out = r.json();
  const [row] = await t.db.select().from(s.tenant).where(eq(s.tenant.slug, slug));
  const inside = <T>(fn: () => Promise<T>) => runInTenant(row?.id as string, fn);
  return { out, inside, codes: (code: string) => out.issues.filter((i: Rec) => i.code === code) };
}
const v2Trip = (x: Record<string, Rec[]>, n: string) =>
  (x.trips as Rec[]).find((r) => r.trip_number === n) as Rec;
const v2Load = (x: Record<string, Rec[]>, n: string) =>
  (x.loads as Rec[]).find((r) => r.load_number === n) as Rec;

describe("what a company's own v2 data can hold", () => {
  it("leaves no old delivered trip to be paid again", async () => {
    const { out, inside } = await importInto(
      "delivered",
      (x) => {
        Object.assign(v2Trip(x, "T-2026-0003"), { status: "delivered" });
      },
      "none",
    );
    expect(out.unsettled.map((u: Rec) => u.label)).toContain("trip T-2026-0003");
    await inside(async () => {
      const [trip] = await t.db.select().from(s.trip).where(eq(s.trip.tripNumber, "T-2026-0003"));
      const lines = await t.db
        .select()
        .from(s.settlementLine)
        .where(eq(s.settlementLine.tripId, trip?.id as string));
      expect(lines.map((l) => l.amount)).toEqual(["0.00"]);
    });
  });

  it("moves a load's delivery to where a diverted trip took it, so the load can be billed", async () => {
    const { inside, codes } = await importInto("diverted", (x) => {
      const trip = v2Trip(x, "T-2026-0003");
      const stops = JSON.parse(trip.stops as string);
      const drop = stops.find((q: Rec) => q.stop_type === "delivery");
      const other = (x.facilities as Rec[]).find(
        (f) => !stops.some((q: Rec) => q.facility_id === f.id),
      ) as Rec;
      Object.assign(drop, {
        facility_id: other.id,
        name: other.name,
        load_stop_index: null,
        actual_depart: null,
      });
      trip.stops = JSON.stringify(stops);
      Object.assign(v2Load(x, "1003"), { status: "delivered" });
    });
    expect(codes("moved_stop")).toHaveLength(1);
    expect(codes("delivery_time")).toHaveLength(1);
    expect(codes("freight_stop")).toEqual([]);
    expect(codes("cannot_invoice")).toEqual([]);
    await inside(async () => {
      const [load] = await t.db.select().from(s.load).where(eq(s.load.loadNumber, "1003"));
      expect(await loadDeliveredAt(t.db, load?.id as string)).not.toBeNull();
    });
  });

  it("dates an old invoice by its delivery, not by the day its load was last touched", async () => {
    const { out, inside } = await importInto("undated", (x) => {
      Object.assign(v2Load(x, "1002"), {
        status: "settled",
        invoice_date: null,
        updated_at: "2027-08-04T00:00:00Z",
      });
      x.events = (x.events as Rec[]).filter((e) => e.entity_id !== v2Load(x, "1002").id);
      Object.assign(v2Load(x, "1003"), { status: "delivered" });
    });
    // G-1 is an open administrative load, which v2 bills without delivering.
    expect(out.unbilled.map((l: Rec) => l.label)).toEqual(["load 1003", "load G-1"]);
    await inside(async () => {
      const [i] = await t.db.select().from(s.invoice).where(eq(s.invoice.invoiceNumber, "INV-78"));
      expect(i?.invoicedOn.slice(0, 7)).toBe("2026-09");
      const days = (await t.db.select().from(s.payment)).map((p) => p.receivedOn);
      expect(days).toContain(i?.invoicedOn);
    });
  });

  it("pays no detention for a departure it had to guess, and names what differs", async () => {
    const { out } = await importInto("guessed", (x) => {
      const trip = v2Trip(x, "T-2026-0003");
      const stops = JSON.parse(trip.stops as string);
      stops.find((q: Rec) => q.stop_type === "delivery").actual_depart = null;
      // Ten hours fuelling: v2 paid detention there, v3 does not.
      stops.push({
        sequence: 9,
        stop_type: "fuel",
        name: "Truck stop",
        actual_arrive: "2026-09-04T01:00:00",
        actual_depart: "2026-09-04T11:00:00",
        timezone: "America/Chicago",
      });
      trip.stops = JSON.stringify(stops);
    });
    const d = out.payDifferences.find((p: Rec) => p.tripNumber === "T-2026-0003");
    expect(d.v3).toBeLessThan(d.v2);
    expect(d.why).toMatch(/^detention \S+ in v2, \S+ in v3/);
  });

  it("reads old UTC stop times as days at the stop, and ignores a mistyped year", async () => {
    const { inside } = await importInto("utc", (x) => {
      const load = v2Load(x, "1002");
      Object.assign(load, { status: "settled", invoice_date: null, updated_at: "2026-12-01T00:00:00Z" });
      x.events = (x.events as Rec[]).filter((e) => e.entity_id !== load.id);
      const stops = JSON.parse(load.stops as string);
      const drop = stops.find((q: Rec) => q.stop_type === "delivery");
      Object.assign(drop, {
        actual_arrive: null,
        actual_depart: "2026-10-01T02:30:00Z",
        timezone: "America/Chicago",
      });
      stops.push({ ...drop, sequence: 9, actual_depart: "2062-10-01T02:30:00" });
      load.stops = JSON.stringify(stops);
      for (const q of x.trips as Rec[]) if (q.load_id === load.id) q.load_id = null;
    });
    await inside(async () => {
      const [i] = await t.db.select().from(s.invoice).where(eq(s.invoice.invoiceNumber, "INV-78"));
      expect(i?.invoicedOn).toBe("2026-09-30");
    });
  });

  it("names a delivered load v3 cannot bill", async () => {
    const { codes } = await importInto("no-trip", (x) => {
      Object.assign(v2Load(x, "1008"), { status: "delivered" });
    });
    expect(codes("cannot_invoice").map((i: Rec) => i.record)).toEqual(["load 1008"]);
  });

  it("gives one load stop to one live trip, the one that went", async () => {
    const { inside } = await importInto("two-trips", (x) => {
      const trip = v2Trip(x, "T-2026-0003");
      const stops = JSON.parse(trip.stops as string).map((q: Rec) => ({
        ...q,
        actual_arrive: null,
        actual_depart: null,
      }));
      (x.trips as Rec[]).unshift({
        ...trip,
        id: "99999999-0000-4000-8000-0000000000aa",
        trip_number: "T-EARLY",
        status: "planned",
        settlement_ref: null,
        stops: JSON.stringify(stops),
      });
    });
    await inside(async () => {
      const [early] = await t.db.select().from(s.trip).where(eq(s.trip.tripNumber, "T-EARLY"));
      const rows = await t.db
        .select()
        .from(s.tripStop)
        .where(eq(s.tripStop.tripId, early?.id as string));
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.loadStopId === null)).toBe(true);
    });
  });

  it("brings a text file across as a PDF with the original inside", async () => {
    const { inside, codes } = await importInto("text", () => {});
    expect(codes("text_file")).toHaveLength(1);
    expect(codes("file_type")).toEqual([]);
    await inside(async () => {
      const [doc] = await t.db.select().from(s.document).where(eq(s.document.title, "notes.txt"));
      const [page] = await t.db
        .select()
        .from(s.documentPage)
        .where(eq(s.documentPage.documentId, doc?.id as string));
      expect(page?.filename).toBe("notes.txt.pdf");
      const [kept] = await t.db
        .select()
        .from(s.blob)
        .where(eq(s.blob.sha256, page?.sha256 as string));
      expect(kept?.mediaType).toBe("application/pdf");
      const bytes = readFileSync(
        join(
          store,
          kept?.sha256.slice(0, 2) as string,
          kept?.sha256.slice(2, 4) as string,
          kept?.sha256 as string,
        ),
      );
      expect(bytes.length).toBe(kept?.size);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(kept?.sha256);
    });
  });

  it("keeps from drivers what v2 kept from them", async () => {
    const { inside, codes } = await importInto("private", (x) => {
      Object.assign(v2Load(x, "1001"), { cancellation_reason: "Will not pay us" });
      Object.assign(v2Trip(x, "T-2026-0003"), { status: "cancelled" });
      Object.assign(v2Load(x, "1003"), { cancellation_reason: "Off to collections" });
      const truck = (x.blobs as Rec[]).find((b) => b.name === "truck photo.png") as Rec;
      Object.assign(truck, { visibility: "private" });
      const memo = (x.blobs as Rec[]).find((b) => b.name === "memo about driver.pdf") as Rec;
      Object.assign(memo, { name: "fuel surcharge agreement.pdf" });
    });
    await inside(async () => {
      const docs = await t.db.select().from(s.document);
      const of = (title: string) => docs.find((d) => d.title === title);
      expect(of("fuel surcharge agreement.pdf")).toMatchObject({
        type: "invoice_backup",
        tags: expect.arrayContaining(["private in v2", "fuel receipt"]),
      });
      expect(of("truck photo.png")?.type).toBe("invoice_backup");
      const [trip] = await t.db.select().from(s.trip).where(eq(s.trip.tripNumber, "T-2026-0003"));
      expect(trip?.cancelNote).toBe("Cancelled in OllieFMS v2");
      expect(trip?.internalNotes).toContain("Off to collections");
    });
    expect(codes("private_document").length).toBeGreaterThanOrEqual(2);
  });

  it("does not let a closing statement or a mistyped period stop later pay", async () => {
    const { inside, codes } = await importInto(
      "periods",
      (x) => {
        for (const r of x.trips as Rec[]) if (r.settlement_ref) r.pay_period_end = "2062-09-05";
      },
      "2026-09-01",
    );
    expect(codes("period_end").length).toBeGreaterThan(0);
    await inside(async () => {
      const ends = (await t.db.select().from(s.settlement)).map((x) => x.periodEnd);
      expect(ends.every((e) => e < "2026-12-01")).toBe(true);
    });
  });

  it("takes text with NUL characters in it", async () => {
    const { inside } = await importInto("nul", (x) => {
      Object.assign((x.blobs as Rec[])[0] as Rec, { summary: "read\u0000badly" });
    });
    await inside(async () => {
      const [r] = await t.db
        .select()
        .from(s.v2ImportRecord)
        .where(sql`${s.v2ImportRecord.source}->>'summary' = 'readbadly'`);
      expect(r).toBeTruthy();
    });
  });

  it("refuses where the database does not separate companies", async () => {
    const r = await cli(t, ["v2", "import", EXPORT, "--dry-run", "--tenant", "nul"], {
      env: { DOCUMENT_STORE_PATH: store, DATABASE_URL: t.adminUrl },
    });
    expect(r.code).toBe(4);
    expect(r.stderr).toContain("ignores row-level security");
  });

  it("replaces after an invoice was looked at, but not over a pin somebody set", async () => {
    const { inside } = await importInto("looked", () => {});
    const again = (...more: string[]) =>
      run(["import", EXPORT, "--pay-from", "all", "--replace", "--tenant", "looked", ...more]);
    await inside(async () => {
      const [inv] = await t.db.select().from(s.invoice).limit(1);
      await t.db
        .insert(s.invoiceRendition)
        .values({ invoiceId: inv?.id, version: 1, pdf: Buffer.from("x"), sha256: "x" } as never);
    });
    expect((await again()).stderr).toBe("");
    await inside(async () => {
      const [f] = await t.db.select().from(s.facility).where(isNotNull(s.facility.lat)).limit(1);
      await t.db
        .update(s.facility)
        .set({ lat: 40, lng: -90, geocodeStatus: "manual", geocodeSource: null, geocodedAt: null } as never)
        .where(eq(s.facility.id, f?.id as string));
    });
    const refused = await again();
    expect(refused.code).toBe(4);
    expect(refused.stderr).toContain("1 in facility");
  });
});

describe("v2 data that is not tidy", () => {
  it("imports what it can and names the rest", async () => {
    const made = await createTenant(t.db, { slug: "messy", name: "Messy" });
    const dir = altered((x) => {
      const loads = x.loads as Rec[];
      const trips = x.trips as Rec[];
      const by = (n: string) => loads.find((l) => l.load_number === n) as Rec;
      const id = (n: number) => `99999999-0000-4000-8000-00000000000${n}`;
      loads.push({ ...by("1003"), id: id(1) }); // the same number, live, same customer
      loads.push({ ...by("1002"), id: id(2), load_number: "2002", customer_name: "Somebody Else" }); // the same invoice number
      loads.push({ ...by("1002"), id: id(3), load_number: "2003", status: "settled" }); // on INV-78 with 1002, and paid
      loads.push({
        ...by("1002"),
        id: id(4),
        load_number: "2004",
        invoice_number: "NEG",
        rate_items: '[{"description":"Short pay","amount_usd":-50}]',
      });
      loads.push({
        ...by("1002"),
        id: id(5),
        load_number: "2005",
        invoice_number: null,
        invoice_date: null,
        rate_items: "[]",
      });
      const [first] = trips as [Rec];
      const stops = JSON.parse(first.stops as string);
      stops[0].actual_depart = "2026-09-01T06:00:00"; // before the arrival
      stops[1].actual_arrive = null; // a departure with no arrival
      stops.push({
        sequence: 2,
        stop_type: "delivery",
        name: "Side yard",
        address: null,
        timezone: "America/Chicago",
      });
      stops.push({ sequence: 3, stop_type: "waypoint" });
      trips.push({
        ...first,
        id: id(6),
        driver_id: id(7), // deleted in v2
        truck_id: id(8),
        settlement_ref: "wk36",
        stops: JSON.stringify(stops),
        previous_trip_id: first.id,
      });
      // Two still to be dispatched: one with what the truck pulls, one bobtail.
      const plan = { ...trips[3], status: "assigned", stops: "[]", load_id: null, load_number: null };
      trips.push({ ...plan, id: "88888888-0000-4000-8000-000000000001", trip_number: "PLAN-1" });
      trips.push({
        ...plan,
        id: "88888888-0000-4000-8000-000000000002",
        trip_number: "PLAN-2",
        trailer_ids: "[]",
      });
      (x.facilities as Rec[])[0] = { ...(x.facilities as Rec[])[0], tags: "not json" };
      // An older v2 that lacked these columns.
      for (const d of x.drivers as Rec[])
        for (const c of ["terminal_id", "loaded_rate_per_mile", "blob_ids"]) delete d[c];
      delete x.events;
    });
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    delete manifest.tables.events;
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    const r = await run(["import", dir, "--pay-from", "2026-01-01", "--json", "--tenant", "messy"]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    const out = r.json();
    for (const total of out.totals) expect(total.v3).toBe(total.v2);
    const codes = new Set(out.issues.map((i: Rec) => i.code));
    for (const c of [
      "duplicate_number",
      "negative_invoice",
      "invoice_number",
      "empty_invoice",
      "deleted_record",
      "stop_times",
      "stop_place",
      "stop_facility",
      "unreadable",
      "paid_date",
    ]) {
      expect(codes, c).toContain(c);
    }
    // As migration 0094: a trip with just its truck's trailers follows it.
    const trips = await runInTenant(made.id, () => t.db.select().from(s.trip).orderBy(s.trip.tripNumber));
    expect(
      trips.filter((x) => x.tripNumber.startsWith("PLAN")).map((x) => [x.status, x.trailersFollowTruck]),
    ).toEqual([
      ["assigned", true],
      ["assigned", false],
    ]);
    expect(trips.filter((x) => x.dispatchedAt !== null).some((x) => x.trailersFollowTruck)).toBe(false);
  });
});
