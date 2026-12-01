import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { registerAction, resetRegistry } from "../../src/actions/registry.js";
import { BUILTIN_ISSUER } from "../../src/core/auth/directory.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { events, idempotencyKeys, principal as principalTable } from "../../src/db/schema/index.js";
import { writeEvent } from "../../src/events/journal.js";
import { uuidv7 } from "../../src/ids.js";
import { internal } from "../../src/policy/present.js";
import { ALLOW } from "../../src/policy/types.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { json } from "../helpers/cli.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

const PASSWORD = "correct horse battery";

let t: TestApp;
const linkedAsked: string[] = [];
let userId: string;
let principalId: string;
let headers: Record<string, string>;
let key: { id: string; headers: Record<string, string> };

beforeAll(async () => {
  registerAction({
    resource: "notes",
    name: "mark",
    scope: SCOPE.maintenanceDelete,
    summary: "Write one event",
    input: z.object({}),
    output: z.object({ id: z.string() }),
    mcp: { name: "mark_note", description: "Mark a note." },
    policy: {
      listFilter: () => null,
      canRead: () => true,
      fieldMask: () => new Set(["id" as const]),
      canAct: () => ALLOW,
    },
    load: async (_ctx, id) => internal({ id }),
    handler: async (ctx, row) => {
      await writeEvent(ctx.tx, {
        type: "note.marked",
        entityKind: "note",
        entityId: row.id,
        actor: ctx.principal,
      });
      return row;
    },
  });
  t = await testApp(
    {},
    {
      driverProfileIdFor: async (asked) => {
        linkedAsked.push(asked);
        return asked === principalId ? "driver-9" : null;
      },
    },
  );
  userId = (await createUser(t, { username: "pat.principal", password: PASSWORD, roles: ["owner"] })).id;
  // The builtin identity under an id that is not the user's, so a place that still
  // uses the user id shows.
  await t.db
    .update(principalTable)
    .set({ issuer: "https://idp.example.test" })
    .where(eq(principalTable.id, userId));
  principalId = uuidv7();
  await t.db.insert(principalTable).values({
    id: principalId,
    kind: "user",
    issuer: BUILTIN_ISSUER,
    subject: userId,
    displayName: "Pat Principal",
  });
  headers = (await signInAs(t, "pat.principal", PASSWORD)).headers;
  const created = await t.app.request(`/v1/users/${userId}/api-keys`, json({ name: "k" }, headers));
  const body = (await created.json()) as { id: string; key: string };
  key = { id: body.id, headers: { authorization: `Bearer ${body.key}` } };
});
afterAll(async () => {
  resetRegistry();
  await t.stop();
});

const mark = (id: string, as: Record<string, string>) =>
  t.app.request(`/v1/notes/${id}/mark`, json({}, { ...as, "idempotency-key": `mark-${id}` }));

const lastEvent = async (entityId: string) =>
  (
    await t.db
      .select()
      .from(events)
      .where(and(eq(events.entityKind, "note"), eq(events.entityId, entityId)))
      .orderBy(desc(events.id))
  )[0];

const keyRows = (name: string) =>
  t.db.select({ id: idempotencyKeys.principalId }).from(idempotencyKeys).where(eq(idempotencyKeys.key, name));

describe("what is recorded about a principal", () => {
  it("names the principal as a session's actor and idempotency owner", async () => {
    expect((await mark("by-session", headers)).status).toBe(200);
    expect(await lastEvent("by-session")).toMatchObject({
      actorKind: "user",
      actorId: principalId,
      onBehalfOfUserId: null,
    });
    expect(await keyRows("mark-by-session")).toEqual([{ id: `principal:${principalId}` }]);
  });

  it("names the principal behind an API key", async () => {
    expect((await mark("by-key", key.headers)).status).toBe(200);
    expect(await lastEvent("by-key")).toMatchObject({
      actorKind: "apikey",
      actorId: key.id,
      onBehalfOfUserId: principalId,
    });
    expect(await keyRows("mark-by-key")).toEqual([{ id: `principal:${principalId}` }]);
  });

  it("looks the driver profile up by principal", async () => {
    linkedAsked.length = 0;
    for (const as of [headers, key.headers]) {
      const me = await (await t.app.request("/v1/me", { headers: as })).json();
      expect(me).toMatchObject({
        id: principalId,
        displayName: "Pat Principal",
        kind: "user",
        driverProfileId: "driver-9",
      });
    }
    expect(linkedAsked).toEqual([principalId, principalId]);
  });

  it("never sends the builtin issuer to a client", async () => {
    for (const path of ["/v1/me", `/v1/users/${userId}/credentials`, "/v1/events", "/openapi.json"]) {
      const res = await t.app.request(path, { headers });
      expect(res.status, path).toBe(200);
      const text = await res.text();
      expect(text, path).not.toContain(`"issuer":"${BUILTIN_ISSUER}"`);
    }
    const session = await t.app.request("/v1/auth/get-session", { headers });
    expect(await session.text()).not.toContain(BUILTIN_ISSUER);
  });
});
