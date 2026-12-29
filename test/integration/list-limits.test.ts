import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// How long a list may take, and how many one company reads at once
// (docs/design/list-limits.md). A lock on the truck table stands in for a
// query that takes long.

let t: TestApp;
let headers: Record<string, string>;
let truckId: string;

const get = async (path: string): Promise<Response> => t.app.request(path, { headers });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const state = async (p: Promise<Response>) =>
  Promise.race([p.then((r) => r.status), wait(300).then(() => "waiting")]);

async function whileLocked(run: () => Promise<void>) {
  const client = await t.pool.connect();
  try {
    await client.query("begin");
    await client.query("lock table truck in access exclusive mode");
    await run();
  } finally {
    await client.query("rollback");
    client.release();
  }
}

beforeAll(async () => {
  t = await testApp({ LIST_TIMEOUT_SECONDS: "1", LISTS_AT_ONCE: "2" });
  await createUser(t, { username: "ll-owner", password: "correct horse battery", roles: ["owner"] });
  headers = (await accessTokenFor(t, "ll-owner")).headers;
  const made = await t.app.request("/v1/trucks", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ unitNumber: "1" }),
  });
  truckId = ((await made.json()) as { id: string }).id;
});
afterAll(async () => {
  await t?.stop();
});

describe("limits on lists", () => {
  it("stops a list that takes too long, and nothing else", async () => {
    const waited: Array<Promise<Response>> = [];
    await whileLocked(async () => {
      const one = get(`/v1/trucks/${truckId}`);
      waited.push(one);
      const res = await get("/v1/trucks");
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/list-too-slow" });
      // A single record is no list: it goes on waiting past the limit.
      await wait(500);
      expect(await state(one)).toBe("waiting");
    });
    expect((await waited[0])?.status).toBe(200);
    expect((await get("/v1/trucks")).status).toBe(200);
  });

  it("limits the company's figures too, which every home page reads", async () => {
    await whileLocked(async () => {
      const res = await get("/v1/performance");
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/list-too-slow" });
    });
    expect((await get("/v1/performance")).status).toBe(200);
  });

  it("puts the database's own setting back on every connection", async () => {
    await Promise.all(Array.from({ length: 6 }, () => get("/v1/trucks")));
    const clients = await Promise.all(Array.from({ length: 6 }, () => t.pool.connect()));
    try {
      for (const c of clients) {
        const { rows } = await c.query("select current_setting('statement_timeout') as ms");
        expect(rows).toEqual([{ ms: "0" }]);
      }
    } finally {
      for (const c of clients) c.release();
    }
  });

  it("reads a few lists at once, the rest in turn, and other requests go on", async () => {
    await whileLocked(async () => {
      const long = [get("/v1/trucks"), get("/v1/trucks")];
      await wait(50);
      const next = get("/v1/customers");
      expect(await state(next)).toBe("waiting");
      expect((await get("/v1/me")).status).toBe(200);
      // Refused before it would take a turn.
      expect((await t.app.request("/v1/customers")).status).toBe(401);
      expect((await Promise.all(long)).map((r) => r.status)).toEqual([422, 422]);
      expect((await next).status).toBe(200);
    });
  });
});
