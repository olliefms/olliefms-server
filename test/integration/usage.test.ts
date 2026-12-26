import { serve } from "@hono/node-server";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { blob, tenant } from "../../src/db/schema/index.js";
import { asSystem, runInTenant } from "../../src/tenancy/context.js";
import { measureUsage } from "../../src/usage/measure.js";
import { flushUsage, noteAllowance, noteUsage, startMeter, utcDay } from "../../src/usage/meter.js";
import { usageBetween } from "../../src/usage/store.js";
import { type TestApp, testApp } from "../helpers/app.js";

// What each company uses of what costs money (docs/design/usage.md).

const A = "00000000-0000-7000-8000-00000000000a";
const B = "00000000-0000-7000-8000-00000000000b";
const today = utcDay();
let t: TestApp;

beforeAll(async () => {
  t = await testApp();
  await t.db.insert(tenant).values([
    { id: A, slug: "acme", name: "Acme" },
    { id: B, slug: "bolt", name: "Bolt" },
  ]);
});
afterAll(() => t.stop());
beforeEach(async () => {
  await flushUsage(t.db);
  await asSystem(() => t.db.execute(sql`delete from tenant_usage`));
});

const used = async (slug: string, from = today, to = today) =>
  (await usageBetween(t.db, from, to)).tenants.find((x) => x.slug === slug);

it("adds up what each company used, and never another's", async () => {
  runInTenant(A, () => {
    noteUsage("map_requests");
    noteUsage("map_requests", 2);
    noteUsage("server_ms", 0.6);
  });
  runInTenant(B, () => noteUsage("emails"));
  // The server's own work is nobody's.
  asSystem(() => noteUsage("emails", 50));
  await flushUsage(t.db);
  runInTenant(A, () => noteUsage("map_requests"));
  await flushUsage(t.db);
  await flushUsage(t.db);
  expect(await used("acme")).toMatchObject({ mapRequests: 4, serverMs: 1, emails: 0, fileBytes: null });
  expect(await used("bolt")).toMatchObject({ mapRequests: 0, emails: 1 });
  const all = await usageBetween(t.db, today, today);
  expect(all.mapRequestDays).toEqual([{ day: today, requests: 4 }]);
  expect(await used("acme", "2026-01-01", "2026-01-31")).toMatchObject({ mapRequests: 0 });
});

it("keeps what it could not write for the next time, and leaves out a company that is gone", async () => {
  runInTenant(A, () => noteUsage("emails", 3));
  const broken = {
    execute: async () => {
      throw new Error("the database is away");
    },
  } as unknown as typeof t.db;
  await expect(flushUsage(broken)).rejects.toThrow("away");
  runInTenant(A, () => noteUsage("emails"));
  runInTenant("00000000-0000-7000-8000-0000000000ff", () => noteUsage("emails"));
  const meter = startMeter(t.db);
  await meter.stop();
  expect(await used("acme")).toMatchObject({ emails: 4 });
});

it("shares the whole database out by what is stored, and adds up the files", async () => {
  const file = (n: number, size: number) => ({
    sha256: String(n).padStart(64, "0"),
    size,
    mediaType: "application/pdf" as const,
  });
  await runInTenant(A, () => t.db.insert(blob).values(Array.from({ length: 300 }, (_, i) => file(i, 1000))));
  await runInTenant(B, () => t.db.insert(blob).values([file(1, 7)]));
  await measureUsage(t.db);
  // Measured again the same day, it takes the place of the first.
  await measureUsage(t.db);
  const all = await usageBetween(t.db, today, today);
  const [a, b] = ["acme", "bolt"].map((s) => all.tenants.find((x) => x.slug === s));
  expect(a?.fileBytes).toBe(300_000);
  expect(b?.fileBytes).toBe(7);
  expect(a?.databaseBytes).toBeGreaterThan((b?.databaseBytes ?? 0) * 5);
  const parts = all.tenants.reduce((sum, x) => sum + (x.databaseBytes ?? 0), 0);
  expect(parts).toBeLessThan(all.databaseBytes ?? 0);
  expect(all.measuredAt).not.toBeNull();
  // A later day still knows it; an earlier one doesn't.
  expect(await used("acme", "2099-01-01", "2099-01-02")).toMatchObject({ fileBytes: 300_000 });
  expect(await used("acme", "2020-01-01", "2020-01-02")).toMatchObject({ fileBytes: null });
});

it("forgets numbers after 400 days", async () => {
  await asSystem(() =>
    t.db.execute(sql`insert into tenant_usage (tenant_id, day, kind, amount)
      values (${A}, current_date - 402, 'emails', 1), (${A}, current_date - 390, 'emails', 1)`),
  );
  await measureUsage(t.db);
  const left = await asSystem(() =>
    t.db.execute(sql`select 1 from tenant_usage where kind = 'emails' and tenant_id = ${A}`),
  );
  expect(left.rows).toHaveLength(1);
});

it("counts requests and the bytes of their answers on a real connection", async () => {
  const server = serve({ fetch: t.app.fetch, port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as { port: number };
  let bytes = 0;
  // Two on one connection, each counted by itself.
  for (let i = 0; i < 2; i++)
    bytes += (await (await fetch(`http://localhost:${port}/openapi.json`)).arrayBuffer()).byteLength;
  await new Promise((resolve) => server.close(resolve));
  await flushUsage(t.db);
  const mine = await used("default");
  expect(mine?.requests).toBe(2);
  expect(mine?.sentBytes).toBeGreaterThan(bytes);
  expect(mine?.sentBytes).toBeLessThan(bytes * 1.1);
  expect(mine?.serverMs).toBeGreaterThan(0);
});

it("says what the routing service last said is left", async () => {
  expect((await usageBetween(t.db, today, today)).routingAllowance).toBeNull();
  const said = {
    limit: 2000,
    remaining: 1500,
    resetsAt: "2026-12-27T00:00:00.000Z",
    at: "2026-12-26T12:00:00.000Z",
  };
  noteAllowance(said);
  await flushUsage(t.db);
  expect((await usageBetween(t.db, today, today)).routingAllowance).toEqual(said);
});
