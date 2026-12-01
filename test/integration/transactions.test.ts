import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { registerAction, resetRegistry } from "../../src/actions/registry.js";
import type { ActionContext } from "../../src/actions/types.js";
import { events, settings } from "../../src/db/schema/index.js";
import { writeEvent } from "../../src/events/journal.js";
import { fields, internal } from "../../src/policy/present.js";
import { ALLOW } from "../../src/policy/types.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

let t: TestApp;
let h: Record<string, string>;
let seen: ActionContext | undefined;

beforeAll(async () => {
  resetRegistry();
  registerAction({
    resource: "widgets",
    name: "explode",
    scope: "maintenance:delete",
    summary: "Writes a row and an event, then throws",
    input: z.object({}),
    output: z.object({ id: z.string() }),
    mcp: { name: "explode_widget", description: "explode" },
    policy: {
      listFilter: () => null,
      canRead: () => true,
      fieldMask: () => fields<{ id: string }>()("id"),
      canAct: () => ALLOW,
    },
    load: async () => internal({ id: "boom" }),
    handler: async (ctx) => {
      seen = ctx;
      await ctx.tx.insert(settings).values({ key: "explode-marker", value: { hit: true } });
      await writeEvent(ctx.tx, {
        type: "widgets.explode",
        entityKind: "widgets",
        entityId: "boom",
        actor: ctx.principal,
      });
      throw new Error("boom");
    },
  });
  t = await testApp();
  await createUser(t, { username: "olivia.owner", password: "correct horse battery", roles: ["owner"] });
  h = (await accessTokenFor(t, "olivia.owner")).headers;
});
afterAll(async () => {
  await t.stop();
});

const explode = () =>
  t.app.request("/v1/widgets/boom/explode", {
    method: "POST",
    headers: { ...h, "content-type": "application/json" },
    body: "{}",
  });

describe("action transaction rollback", () => {
  it("rolls back both the row write and the event write when the handler throws", async () => {
    const res = await explode();
    expect(res.status).toBe(500);
    const marker = await t.db.query.settings.findFirst({ where: eq(settings.key, "explode-marker") });
    expect(marker).toBeUndefined();
    const evs = await t.db.select().from(events).where(eq(events.type, "widgets.explode"));
    expect(evs).toHaveLength(0);
  });
  it("gives the handler tx but no db, not even via deps", async () => {
    await explode();
    expect(seen).toHaveProperty("tx");
    expect(seen).not.toHaveProperty("db");
    expect(seen?.deps).not.toHaveProperty("db");
  });
});
