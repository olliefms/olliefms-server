import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import {
  adminAudit,
  documentAccess,
  moduleState,
  position,
  setTenantSetting,
} from "../../src/db/schema/index.js";
import { bodyOf, endDownloads } from "../../src/export/body.js";
import { EXPORTED, LEFT_OUT } from "../../src/export/catalog.js";
import { nameOf, planParts } from "../../src/export/files.js";
import { recordFiles } from "../../src/export/records.js";
import { exportSlots } from "../../src/export/routes.js";
import { type StreamEntry, zipStream } from "../../src/export/zip.js";
import { uuidv7 } from "../../src/ids.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, seedTruck, switchTabletsOn, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// A company's own copy of everything (docs/design/closed-companies.md).

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
type Json = Record<string, unknown>;
type Plan = {
  records: { url: string; filename: string };
  files: Array<{ url: string; filename: string; files: number; bytes: number }>;
  totals: { files: number; bytes: number };
  downloads: Array<{ part: string; files: number | null; by: { name: string } }>;
};

const PDF = new TextEncoder().encode("%PDF-1.7\n%export page\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]);

let t: TestApp;
let dir: string;
let storeDir: string;
let owner: H;
let ownerId: string;
let documentId: string;

const send = (h: H, method: string, path: string, body?: unknown) =>
  t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
async function json(res: Response | Promise<Response>, status = 200): Promise<Json> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as Json;
}
const plan = async () => (await json(send(owner, "GET", "/v1/export"))) as unknown as Plan;

// Opens an archive with two readers that are not ours, and gives its files.
let archives = 0;
async function opened(bytes: Uint8Array): Promise<Map<string, Buffer>> {
  const at = join(dir, `a${archives++}`);
  await writeFile(`${at}.zip`, bytes);
  execFileSync("unzip", ["-tq", `${at}.zip`]);
  execFileSync("python3", [
    "-I",
    "-c",
    "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; z.extractall(sys.argv[2])",
    `${at}.zip`,
    at,
  ]);
  const files = new Map<string, Buffer>();
  for (const e of await readdir(at, { recursive: true, withFileTypes: true })) {
    const path = join(e.parentPath, e.name);
    if (e.isFile()) files.set(path.slice(at.length + 1), await readFile(path));
  }
  return files;
}
async function download(path: string, h = owner) {
  const res = await send(h, "GET", path);
  expect(res.status).toBe(200);
  return { res, files: await opened(new Uint8Array(await res.arrayBuffer())) };
}
async function collect(source: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const all: Uint8Array[] = [];
  for await (const b of source) all.push(b);
  return Buffer.concat(all);
}
async function* from(entries: StreamEntry[]) {
  yield* entries;
}
async function* pieces(...texts: string[]) {
  yield* texts;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "olliefms-export-"));
  storeDir = await mkdtemp(join(tmpdir(), "olliefms-export-store-"));
  t = await testApp({ DOCUMENT_STORE_PATH: storeDir });
  await switchTabletsOn(t.db);
  ownerId = (await createUser(t, { username: "boss", password: PASSWORD, roles: ["owner"] })).id;
  owner = (await accessTokenFor(t, "boss")).headers;
  const customer = await json(send(owner, "POST", "/v1/customers", { name: '=HYPERLINK(1), Été "x"' }), 201);
  await json(send(owner, "PATCH", "/v1/settings/fleet", { GEOFENCE: "off" }));
  await json(send(owner, "PATCH", "/v1/settings/features", { driver_tips: false }));
  await setTenantSetting(t.db, "email.smtp", { password: "sealed" });
  await setTenantSetting(t.db, "company.time_zone", "America/Denver");
  const form = new FormData();
  form.set(
    "metadata",
    JSON.stringify({ type: "other", title: "Rates / 2026", links: [{ kind: "customer", id: customer.id }] }),
  );
  form.append("page", new Blob([PDF]), "a.pdf");
  form.append("page", new Blob([PNG]), "b.png");
  const made = await t.app.request("/v1/documents", { method: "POST", headers: owner, body: form });
  documentId = String((await json(made, 201)).id);
});
afterAll(async () => {
  await t?.stop();
  for (const d of [dir, storeDir]) if (d) await rm(d, { recursive: true, force: true });
});

describe("what is exported", () => {
  it("names every table of a company's data, once", async () => {
    const { rows } = await t.pool.query<{ name: string }>(
      `select c.relname as name from pg_class c join pg_attribute a on a.attrelid = c.oid
       where c.relkind in ('r', 'p') and c.relnamespace = 'public'::regnamespace
         and not c.relispartition and a.attname = 'tenant_id' and not a.attisdropped`,
    );
    const named = [...Object.keys(EXPORTED), ...Object.keys(LEFT_OUT)].sort();
    expect(named).toEqual(rows.map((r) => r.name).sort());
  });

  it("holds no column that looks like a secret", async () => {
    const { rows } = await t.pool.query<{ name: string; col: string }>(
      `select table_name as name, column_name as col from information_schema.columns
       where table_schema = 'public' and data_type <> 'bytea'`,
    );
    const left = (name: string, col: string) => {
      const def = EXPORTED[name];
      return !def || def.omit?.includes(col) || (def.only && !def.only.includes(col)) || def.replace?.[col];
    };
    const looksSecret = /secret|token|password|credential|hash|cipher|private|_key$|signature|confirm|cookie/;
    const kept = rows
      .filter((r) => looksSecret.test(r.col) && !left(r.name, r.col))
      .map((r) => `${r.name}.${r.col}`)
      .sort();
    // Each looked at: none opens anything.
    expect(kept).toEqual(HARMLESS);
    for (const [name, def] of Object.entries(EXPORTED))
      for (const col of [...(def.omit ?? []), ...(def.only ?? []), ...Object.keys(def.replace ?? {})])
        expect(rows, `${name}.${col}`).toContainEqual({ name, col });
  });
});

describe("the records", () => {
  it("come as spreadsheets and data files that agree with the manifest", async () => {
    const { records } = await plan();
    expect(records.url).toBe("/v1/export/records");
    const { res, files } = await download(records.url);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="[a-z0-9-]+-records\.zip"/);

    const text = (name: string) => (files.get(name) ?? Buffer.from("")).toString("utf8");
    const manifest = JSON.parse(text("manifest.json")) as { records: Record<string, number> };
    expect(Object.keys(manifest.records).sort()).toEqual(Object.keys(EXPORTED).sort());
    for (const [table, count] of Object.entries(manifest.records)) {
      const lines = text(`data/${table}.jsonl`).split("\n").filter(Boolean);
      expect(lines.length, table).toBe(count);
      expect(files.has(`spreadsheets/${table}.csv`), table).toBe(count > 0);
      for (const line of lines) expect(JSON.parse(line)).not.toHaveProperty("tenant_id");
    }
    expect(manifest.records).toMatchObject({ customer: 1, document: 1, document_page: 2 });
    // Exact in the data file; guarded, quoted and marked as UTF-8 in the spreadsheet.
    expect(JSON.parse(text("data/customer.jsonl")).name).toBe('=HYPERLINK(1), Été "x"');
    expect(text("spreadsheets/customer.csv").startsWith("\ufeffid,")).toBe(true);
    expect(text("spreadsheets/customer.csv")).toContain(`"'=HYPERLINK(1), Été ""x"""`);
    expect(text("README.txt")).toContain("Customers");
    // The company's settings are in it; the SMTP server's and the scan marks are not.
    const settings = text("data/tenant_setting.jsonl").split("\n").filter(Boolean);
    expect(settings.map((l) => (JSON.parse(l) as { key: string }).key).sort()).toEqual([
      "company.time_zone",
      "features",
      "truckTablets",
      "tunable:GEOFENCE",
    ]);
    expect(Object.keys(JSON.parse(text("data/oauth_client.jsonl").split("\n")[0] ?? "{}"))).toEqual([
      "client_id",
      "disabled",
      "created_at",
      "name",
      "kind",
      "description",
    ]);
    expect((manifest as unknown as Json).notInTheBooksYet).toEqual({ waiting: 0, failed: 0 });
    // The owner's account is in it, how the owner signs in is not.
    const all = [...files.values()].map((b) => b.toString("utf8")).join("\n");
    expect(text("data/user.jsonl")).toContain('"boss"');
    expect(all).not.toMatch(/[0-9a-f]{32}:[0-9a-f]{128}/);
    for (const name of Object.keys(LEFT_OUT)) expect(files.has(`data/${name}.jsonl`), name).toBe(false);
  });

  it("split a table of many rows, and miss none", async () => {
    const truckId = await seedTruck(t.db);
    const at = Date.now();
    await t.db.insert(position).values(
      Array.from({ length: 25 }, (_, i) => ({
        truckId,
        lat: 35 + i / 100,
        lng: -90,
        recordedAt: new Date(at - i * 1000),
        source: "device" as const,
        reportedBy: ownerId,
      })),
    );
    await t.db.insert(moduleState).values([{ name: "acme" }, { name: "addresses" }]);
    const client = await t.pool.connect();
    try {
      await client.query("begin isolation level repeatable read read only");
      const entries = recordFiles(
        client,
        { company: "X", version: "1", at: new Date(), modules: ["acme"], hidden: ["addresses"] },
        { fetch: 4, rows: 10 },
      );
      const files = await opened(await collect(zipStream(entries, new Date())));
      const names = [...files.keys()].filter((f) => f.startsWith("data/position"));
      expect(names.length).toBeGreaterThan(1);
      const ids = names.flatMap((f) =>
        String(files.get(f))
          .split("\n")
          .filter(Boolean)
          .map((l) => (JSON.parse(l) as { id: number }).id),
      );
      expect(new Set(ids).size).toBe(25);
      expect(String(files.get("README.txt"))).toContain("acme");
      // A module the company isn't told of is nowhere in it.
      expect(String(files.get("data/module_state.jsonl"))).toContain("acme");
      expect(String(files.get("data/module_state.jsonl"))).not.toContain("addresses");
      expect(String(files.get("spreadsheets/module_state.csv"))).not.toContain("addresses");
      // Every part of a spreadsheet has its headings.
      expect(String(files.get("spreadsheets/position-2.csv"))).toMatch(/^\ufeffid,/);
    } finally {
      await client.query("rollback");
      client.release();
    }
  });
});

describe("the files", () => {
  it("come with readable names and an index, and are noted as opened", async () => {
    const { files: parts, totals } = await plan();
    expect(totals).toEqual({ files: 2, bytes: PDF.length + PNG.length });
    expect(parts).toHaveLength(1);
    const { files } = await download(String(parts[0]?.url));
    const names = [...files.keys()].sort();
    expect(names).toHaveLength(3);
    const pdf = names.find((n) => n.endsWith("p1.pdf")) as string;
    expect(pdf).toMatch(/^other\/\d{4}-\d\d-\d\d customer =HYPERLINK\(1\), Été x [0-9a-f]{12} p1\.pdf$/);
    expect(files.get(pdf)?.equals(PDF)).toBe(true);
    const index = String(files.get(names.find((n) => n.startsWith("index ")) as string));
    expect(index).toContain(documentId);
    expect(index).toContain("Rates / 2026");
    const seen = await t.db.select().from(documentAccess).where(eq(documentAccess.documentId, documentId));
    expect(
      seen
        .filter((a) => a.via === "export")
        .map((a) => a.page)
        .sort(),
    ).toEqual([1, 2]);
  });

  it("are cut into parts that hold every file once", async () => {
    const whole = await planParts(t.db);
    const parts = await planParts(t.db, { bytes: 1, files: 10 });
    expect(parts).toHaveLength(2);
    expect(parts[0]?.from).toEqual(whole[0]?.from);
    expect(parts[1]?.through).toEqual(whole[0]?.through);
    const one = await download(
      `/v1/export/files?from=page:${parts[1]?.from.id}&through=page:${parts[1]?.through.id}`,
    );
    expect(one.files.size).toBe(2);
  });

  it("never cut a character in half", () => {
    const name = nameOf({
      n: 0,
      id: "x",
      size: 1,
      made_at: "2026-12-23",
      type: "other",
      about: `${"a".repeat(79)}🚚🚚`,
      title: null,
      document_id: null,
      page: null,
      sha256: null,
      media_type: "image/png",
      archived: false,
    });
    expect(name).toContain(`${"a".repeat(79)}🚚 x.png`);
  });

  it("say which file the store no longer has", async () => {
    const { files: parts } = await plan();
    const [gone] = (await readdir(storeDir, { recursive: true, withFileTypes: true })).filter((e) =>
      e.isFile(),
    );
    const path = join(gone?.parentPath as string, gone?.name as string);
    const bytes = await readFile(path);
    await unlink(path);
    try {
      const { files } = await download(String(parts[0]?.url));
      expect(files.size).toBe(2);
      expect(String([...files].find(([n]) => n.startsWith("index "))?.[1])).toContain(",missing\r\n");
    } finally {
      await writeFile(path, bytes);
    }
  });

  it("refuse a range that is not one, or is empty", async () => {
    expect((await send(owner, "GET", "/v1/export/files?from=x&through=y")).status).toBe(400);
    expect((await send(owner, "GET", "/v1/export/files")).status).toBe(400);
    const none = `logo:${uuidv7()}`;
    expect((await send(owner, "GET", `/v1/export/files?from=${none}&through=${none}`)).status).toBe(404);
  });
});

describe("who may export", () => {
  it("is the owner, and nobody who was not given it", async () => {
    for (const role of ["fleet_manager", "dispatcher", "driver", "billing", "safety"] as const) {
      await createUser(t, { username: `x-${role}`, password: PASSWORD, roles: [role] });
      const h = (await accessTokenFor(t, `x-${role}`)).headers;
      for (const path of ["/v1/export", "/v1/export/records"])
        expect((await send(h, "GET", path)).status, `${role} ${path}`).toBe(403);
    }
    await createUser(t, {
      username: "x-extra",
      password: PASSWORD,
      roles: ["billing"],
      extraScopes: [SCOPE.companyExport] as Scope[],
    });
    const h = (await accessTokenFor(t, "x-extra")).headers;
    expect((await send(h, "GET", "/v1/export")).status).toBe(200);
    expect((await t.app.request("/v1/export")).status).toBe(401);
  });

  it("is never a truck's tablet", async () => {
    const { device, secret } = await enrol(t, owner, { truckId: await seedTruck(t.db), name: "Cab" });
    const { headers } = await unlock(t.app, device.id, secret);
    expect((await send(headers, "GET", "/v1/export")).status).toBe(403);
  });

  it("shows who downloaded what, and a HEAD downloads nothing", async () => {
    const before = await t.db.select().from(adminAudit).where(eq(adminAudit.command, "company export"));
    const parts = (await plan()).files;
    expect((await send(owner, "HEAD", "/v1/export/records")).status).toBe(200);
    expect((await send(owner, "HEAD", String(parts[0]?.url))).status).toBe(200);
    const after = await t.db.select().from(adminAudit).where(eq(adminAudit.command, "company export"));
    expect(after).toHaveLength(before.length);
    const { downloads } = await plan();
    expect(downloads.map((d) => d.part)).toContain("records");
    expect(downloads.find((d) => d.part === "files")?.files).toBe(2);
    expect(downloads.every((d) => d.by.name === "boss")).toBe(true);
  });
});

describe("a download under way", () => {
  it("keeps others waiting, and gives its place back when the client goes", async () => {
    const res = await send(owner, "GET", "/v1/export/records");
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    const second = await send(owner, "GET", "/v1/export/records");
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("30");
    expect(((await second.json()) as Json).type).toMatch(/export-busy$/);
    await reader.cancel();
    await download("/v1/export/records");
    const { rows } = await t.pool.query(
      "select 1 from pg_stat_activity where datname = current_database() and state like 'idle in transaction%'",
    );
    expect(rows).toEqual([]);
  });

  it("counts one company apart from another, and all together", () => {
    const take = exportSlots();
    const a = take("records", "a");
    expect(() => take("records", "a")).toThrow();
    take("records", "b");
    expect(() => take("records", "c")).toThrow();
    a();
    a();
    take("records", "c");
    expect(() => take("records", "d")).toThrow();
  });
});

describe("a download that must end", () => {
  const limits = { idleMs: 60_000, totalMs: 60_000, checkMs: 60_000 };
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const start = (
    given: Partial<typeof limits>,
    options: { slowMs?: number; allowed?: () => Promise<boolean> } = {},
  ) => {
    const done: boolean[] = [];
    let closed = false;
    async function* source() {
      try {
        for (let i = 0; i < 50; i++) {
          if (options.slowMs) await wait(options.slowMs);
          yield new Uint8Array(1);
        }
      } finally {
        closed = true;
      }
    }
    const body = bodyOf(source(), {
      run: (fn) => fn(),
      done: (broken) => done.push(broken),
      ...(options.allowed ? { allowed: options.allowed } : {}),
      limits: { ...limits, ...given },
    });
    return { done, closed: () => closed, all: () => new Response(body).arrayBuffer() };
  };

  it("waits for a slow server, not for a client that stopped reading", async () => {
    const slow = start({ idleMs: 20 }, { slowMs: 25 });
    expect((await slow.all()).byteLength).toBe(50);
    expect(slow.done).toEqual([false]);
    const unread = start({ idleMs: 20 });
    await wait(80);
    expect(unread.done).toEqual([true]);
    expect(unread.closed()).toBe(true);
    await expect(unread.all()).rejects.toThrow(/stopped reading/);
  });

  it("ends at its longest, when it is no longer allowed, and with the server", async () => {
    const long = start({ totalMs: 60 }, { slowMs: 10 });
    await expect(long.all()).rejects.toThrow(/too long/);
    let may = true;
    const cut = start({ checkMs: 0 }, { slowMs: 5, allowed: async () => may });
    setTimeout(() => {
      may = false;
    }, 30);
    await expect(cut.all()).rejects.toThrow(/no longer allowed/);
    const last = start({}, { slowMs: 10 });
    setTimeout(endDownloads, 30);
    await expect(last.all()).rejects.toThrow(/stopping/);
    for (const d of [long, cut, last]) expect(d.done).toEqual([true]);
  });
});

describe("the archive", () => {
  it("opens elsewhere when it is larger than 4 GB or 65,535 files, and when it is empty", async () => {
    const entries: StreamEntry[] = [
      { name: "a/é.txt", text: pieces("one\n", "", "two\n".repeat(50_000)) },
      { name: "none.txt", text: pieces() },
      { name: "b.bin", bytes: new Uint8Array(600_000).fill(7) },
      { name: "c.bin", bytes: new Uint8Array(0) },
    ];
    const files = await opened(await collect(zipStream(from(entries), new Date(), { offset: 10, count: 2 })));
    expect([...files.keys()].sort()).toEqual(["a/é.txt", "b.bin", "c.bin", "none.txt"]);
    expect(files.get("a/é.txt")?.length).toBe(4 + 200_000);
    expect((await collect(zipStream(from([]), new Date()))).length).toBe(22);
  });
});

const HARMLESS = [
  "device.secret_rotated_at",
  "ifta_return.confirmation",
  "inspection_defect.item_key",
  "ledger_entry.signature",
  "ledger_line.rule_key",
  "notification.dedupe_key",
  "settlement_hold.item_key",
  "toll_charge.confirmed",
  "toll_charge.tag_key",
  "toll_tag.tag_key",
  "tracking_link.confirm_sent_at",
  "tracking_link.confirmed_at",
  "trip_plan_driver.confirmed_at",
  "trip_plan_driver.confirmed_by",
  "trip_plan_driver.confirmed_version",
  "trip_plan_driver.confirmed_via",
];
