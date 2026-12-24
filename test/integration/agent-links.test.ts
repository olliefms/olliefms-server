import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { LINK_LIFE_MS, LINKS_EACH } from "../../src/agentLinks/store.js";
import { agentLink, events } from "../../src/db/schema/index.js";
import { trackingTickHandler } from "../../src/tracking/updates.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, seedTruck, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// What the MCP server keeps here for the links it hands out.

type H = Record<string, string>;
let t: TestApp;
let ann: H;
let bob: H;

beforeAll(async () => {
  t = await testApp({});
  const user = async (username: string, role: "owner" | "driver") => {
    await createUser(t, { username, password: "correct horse battery", roles: [role] });
    return (await accessTokenFor(t, username)).headers;
  };
  ann = await user("al-ann", "owner");
  bob = await user("al-bob", "driver");
});
afterAll(async () => {
  await t?.stop();
});

const name = (n: number) => String(n).padStart(43, "n");
const send = (h: H, method: string, n: number | string, body?: unknown) =>
  t.app.request(`/v1/agent-links/${typeof n === "number" ? name(n) : n}`, {
    method,
    headers: { ...h, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

it("keeps what a link stands for, for whoever knows its name, until its owner ends it", async () => {
  const before = await t.db.$count(events);
  const kept = await send(ann, "PUT", 1, { sealed: "abc" });
  expect(kept.status).toBe(200);
  const { expiresAt } = (await kept.json()) as { expiresAt: string };
  const left = Date.parse(expiresAt) - Date.now();
  expect(left).toBeGreaterThan(0);
  expect(left).toBeLessThanOrEqual(LINK_LIFE_MS);

  const opened = await send({}, "GET", 1);
  expect(opened.headers.get("cache-control")).toBe("no-store");
  expect(await opened.json()).toEqual({ sealed: "abc", expiresAt });

  // Sent again, it is the same link; nobody else can take it over or end it.
  expect((await send(ann, "PUT", 1, { sealed: "abc" })).status).toBe(200);
  expect((await send(bob, "PUT", 1, { sealed: "xyz" })).status).toBe(409);
  expect((await send(bob, "DELETE", 1)).status).toBe(204);
  expect((await send({}, "GET", 1)).status).toBe(200);
  expect((await send(ann, "DELETE", 1)).status).toBe(204);
  expect((await send({}, "GET", 1)).status).toBe(404);
  expect(await t.db.$count(events)).toBe(before);
});

it("takes them from signed-in people only, sealed, and not too big", async () => {
  expect((await send({}, "PUT", 2, { sealed: "abc" })).status).toBe(401);
  expect((await send({}, "DELETE", 2)).status).toBe(401);
  const { device, secret } = await enrol(t, ann, { truckId: await seedTruck(t.db), name: "Tablet" });
  const tablet = (await unlock(t.app, device.id, secret)).headers;
  expect((await send(tablet, "PUT", 2, { sealed: "abc" })).status).toBe(403);
  expect((await send(ann, "PUT", "short", { sealed: "abc" })).status).toBe(400);
  expect((await send(ann, "PUT", 2, { sealed: "{}" })).status).toBe(400);
  expect((await send(ann, "PUT", 2, { sealed: "a".repeat(64 * 1024 + 1) })).status).toBe(400);
  expect((await send(ann, "PUT", 2, { sealed: "a".repeat(64 * 1024) })).status).toBe(200);
  expect((await send({ ...ann, "idempotency-key": "k" }, "PUT", 2, { sealed: "abc" })).status).toBe(400);
});

it("ends one on time, and forgets it", async () => {
  await send(ann, "PUT", 3, { sealed: "abc" });
  await t.db.execute(sql`update agent_link set created_at = now() - interval '15 minutes',
    expires_at = now() - interval '1 second' where name = ${name(3)}`);
  expect((await send({}, "GET", 3)).status).toBe(404);
  const { config } = t;
  await trackingTickHandler(t.db, { config }).run({}, {} as never);
  expect(await t.db.$count(agentLink, sql`name = ${name(3)}`)).toBe(0);
});

it("lets the oldest go when somebody has too many", async () => {
  await t.db.execute(sql`insert into agent_link (name, sealed, principal_id, created_at, expires_at)
    select lpad(n::text, 43, 'n'), 'abc', (select principal_id from agent_link where name = ${name(2)}),
      now() - interval '5 minutes' + n * interval '1 millisecond', now() + interval '5 minutes'
    from generate_series(1000, ${999 + LINKS_EACH}) n`);
  await send(bob, "PUT", 4, { sealed: "abc" });
  await send(ann, "PUT", 5, { sealed: "abc" });
  // Hers: number 2 and the new one, and all but the two oldest of the 200.
  expect(await t.db.$count(agentLink)).toBe(LINKS_EACH + 1);
  expect((await send({}, "GET", 1001)).status).toBe(404);
  expect((await send({}, "GET", 1002)).status).toBe(200);
  expect((await send({}, "GET", 4)).status).toBe(200);
});
