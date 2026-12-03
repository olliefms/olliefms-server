import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { registerAction, resetRegistry } from "../../src/actions/registry.js";
import { events, idempotencyKeys } from "../../src/db/schema/index.js";
import { writeEvent } from "../../src/events/journal.js";
import { setIdempotencyKeyWait } from "../../src/http/idempotency.js";
import { fields, internal } from "../../src/policy/present.js";
import { ALLOW, type Policy } from "../../src/policy/types.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// A ledger entry's only durable effect is the event its action writes, so the
// number of events for an entity is the number of times the action committed.
type Entry = { id: string };
const policy: Policy<Entry, null> = {
  listFilter: () => null,
  canRead: (p) => p.kind === "token",
  fieldMask: () => fields<Entry>()("id"),
  canAct: () => ALLOW,
};

let gate: Promise<void> | undefined;
let entered: (() => void) | undefined;
let actionLockTimeout: string | undefined;

function registerLedger() {
  registerAction({
    resource: "ledger",
    name: "append",
    scope: "terminals:write",
    summary: "Append a ledger event",
    input: z.object({}),
    output: z.object({ id: z.string() }),
    mcp: { name: "append_ledger", description: "Append a ledger event." },
    policy,
    load: async (_ctx, id) => internal({ id }),
    handler: async (ctx, row) => {
      const setting = await ctx.tx.execute<{ v: string }>(sql`select current_setting('lock_timeout') as v`);
      actionLockTimeout = setting.rows[0]?.v;
      await writeEvent(ctx.tx, {
        type: "ledger.appended",
        entityKind: "ledger",
        entityId: row.id,
        actor: ctx.principal,
      });
      entered?.();
      if (gate) await gate;
      return row;
    },
  });
}

let t: TestApp;
let h: Record<string, string>;
beforeAll(async () => {
  resetRegistry();
  registerLedger();
  t = await testApp();
  await createUser(t, { username: "olivia.owner", password: "correct horse battery", roles: ["owner"] });
  h = (await accessTokenFor(t, "olivia.owner")).headers;
});
afterAll(async () => {
  await t.stop();
  resetRegistry();
});

const append = (id: string, key: string) =>
  t.app.request(`/v1/ledger/${id}/append`, {
    method: "POST",
    headers: { ...h, "content-type": "application/json", "idempotency-key": key },
    body: "{}",
  });

async function committedRuns(id: string): Promise<number> {
  const rows = await t.db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.entityKind, "ledger"), eq(events.entityId, id)));
  return rows.length;
}

describe("idempotency is atomic with the action", () => {
  it("does not run the action again when recording its response fails", async () => {
    // nextval is not rolled back, so this rejects exactly one update of the key row.
    await t.db.execute(sql`create sequence idem_fail_once`);
    await t.db.execute(sql`
      create function idem_fail_once() returns trigger language plpgsql as $$
      begin
        if nextval('idem_fail_once') = 1 then raise exception 'injected failure recording the response'; end if;
        return new;
      end $$`);
    await t.db.execute(sql`
      create trigger idem_fail_once before update on idempotency_keys
      for each row execute function idem_fail_once()`);
    try {
      const first = await append("e-record-fails", "record-fails");
      expect(first.status).toBe(500);
      const retry = await append("e-record-fails", "record-fails");
      expect(retry.status).toBe(200);
      const again = await append("e-record-fails", "record-fails");
      expect(again.status).toBe(200);
      expect(await committedRuns("e-record-fails")).toBe(1);
    } finally {
      await t.db.execute(sql`drop trigger idem_fail_once on idempotency_keys`);
      await t.db.execute(sql`drop function idem_fail_once()`);
      await t.db.execute(sql`drop sequence idem_fail_once`);
    }
  });

  it("answers a retry that arrives mid-run with the first response, not a 409", async () => {
    let release!: () => void;
    gate = new Promise((r) => {
      release = r;
    });
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    try {
      const first = append("e-mid-run", "mid-run");
      await inside;
      entered = undefined;
      const retry = append("e-mid-run", "mid-run");
      // Give the retry time to reach the key row before the first run finishes.
      await new Promise((r) => setTimeout(r, 300));
      release();
      const [a, b] = await Promise.all([first, retry]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(await b.json()).toEqual(await a.json());
      expect(await committedRuns("e-mid-run")).toBe(1);
    } finally {
      gate = undefined;
      entered = undefined;
    }
  });

  it("answers 409 when the first request outlasts the key wait, and the action runs without it", async () => {
    let release!: () => void;
    gate = new Promise((r) => {
      release = r;
    });
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    setIdempotencyKeyWait(300);
    try {
      const first = append("e-wait-bound", "wait-bound");
      await inside;
      entered = undefined;
      // The key wait applies only to the key row, not to the action's own statements.
      expect(actionLockTimeout).toBe("0");
      const started = Date.now();
      const retry = await append("e-wait-bound", "wait-bound");
      expect(retry.status).toBe(409);
      expect((await retry.json()).type).toBe("https://olliefms.org/problems/idempotency-in-progress");
      expect(Date.now() - started).toBeLessThan(5_000);
      release();
      expect((await first).status).toBe(200);
      expect(await committedRuns("e-wait-bound")).toBe(1);
    } finally {
      setIdempotencyKeyWait(5_000);
      gate = undefined;
      entered = undefined;
    }
  });

  it("leaves no in-progress key behind when the action fails", async () => {
    await t.db.execute(sql`
      create function ledger_reject() returns trigger language plpgsql as $$
      begin raise exception 'injected action failure'; end $$`);
    await t.db.execute(sql`
      create trigger ledger_reject before insert on events
      for each row when (new.entity_id = 'e-fails') execute function ledger_reject()`);
    try {
      expect((await append("e-fails", "fails")).status).toBe(500);
      const rows = await t.db.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, "fails"));
      expect(rows).toEqual([]);
    } finally {
      await t.db.execute(sql`drop trigger ledger_reject on events`);
      await t.db.execute(sql`drop function ledger_reject()`);
    }
  });
});
