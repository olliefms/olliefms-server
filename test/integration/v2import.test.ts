import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as s from "../../src/db/schema/index.js";
import { fsBlobStore } from "../../src/documents/blobStore.js";
import { createTenant } from "../../src/tenancy/store.js";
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
    // What v2 showed drivers is what v3 shows them, and the office's notes stay the office's.
    expect(loads.get("1001")).toMatchObject({
      specialInstructions: "Call ahead",
      notes: "Slow payer",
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
    // The text file is a type v3 does not keep.
    expect(docs.map((d) => [d.title, d.type]).sort()).toEqual([
      ["POD 1001.pdf", "pod"],
      ["dock map.pdf", "other"],
      ["memo about driver.pdf", "invoice_backup"],
      ["ratecon-1001.pdf", "rate_confirmation"],
      ["truck photo.png", "other"],
    ]);
    expect(kept).toHaveLength(5);
    expect(out.issues.filter((i: Rec) => i.code === "file_type").map((i: Rec) => i.record)).toEqual([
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

describe("v2 data that is not tidy", () => {
  it("imports what it can and names the rest", async () => {
    const made = await createTenant(t.db, { slug: "messy", name: "Messy" } as never);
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
    expect(made).toBeTruthy();
  });
});
