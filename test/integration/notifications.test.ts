import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BUILTIN_ISSUER, findPrincipalBySubject, setStatus } from "../../src/core/auth/directory.js";
import { isSignedIn } from "../../src/core/auth/principal.js";
import { ALL_SCOPES, SCOPE } from "../../src/core/auth/scopes.js";
import type { Db } from "../../src/db/client.js";
import { beforeCommit } from "../../src/db/commit.js";
import { events, notification } from "../../src/db/schema/index.js";
import { createEventBus } from "../../src/events/bus.js";
import { EVENTS_WRITE_LOCK, writeEvent } from "../../src/events/journal.js";
import { liveEventReader } from "../../src/events/names.js";
import { registerEventVisibility } from "../../src/events/policy.js";
import { createNotification } from "../../src/notifications/create.js";
import { notificationSource } from "../../src/notifications/routes.js";
import { LocalIssuer } from "../auth-matrix/localIssuer.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { externalApp, provision } from "../helpers/external.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// The notification mechanism (plan §4.2, §7.2 Notifications and Streams). No
// event catalog exists: the producer below is the tests' own, standing in for
// whatever write will one day cause a notification. The tests assert the
// mechanism, never a list of notification types.

const PASSWORD = "correct horse battery";
const HEARTBEAT_MS = 300;
const CLOSE_BUDGET_MS = HEARTBEAT_MS + 150;
const RESOURCE = "http://localhost:3000";

type Person = { userId: string; principalId: string; headers: Record<string, string> };

let t: TestApp;
let local: LocalIssuer;

beforeAll(async () => {
  // Events of this kind are visible to any signed-in caller with events:read,
  // so a notification that leaked onto the events bus would be written.
  registerEventVisibility("nt-cross", (p) => isSignedIn(p));
  t = await testApp({}, { sseHeartbeatMs: HEARTBEAT_MS });
  local = await LocalIssuer.start(RESOURCE);
});

afterAll(async () => {
  await local?.stop();
  await t?.stop();
});

async function person(username: string, role: "driver" | "dispatcher" | "owner"): Promise<Person> {
  const row = await createUser(t, { username, password: PASSWORD, roles: [role] });
  const principal = await findPrincipalBySubject(t.db, BUILTIN_ISSUER, row.id);
  if (!principal) throw new Error("no principal");
  const { headers } = await accessTokenFor(t, username);
  return { userId: row.id, principalId: principal.id, headers };
}

class Refused extends Error {}

// The cause of the last produce(), whether or not it committed.
let lastCause = "";
let causes = 0;

// The tests' stand-in for a causing write: a notification and the write's
// event, in one transaction, both inserted at its commit. fail rolls the whole
// write back. Returns the committed notification, read back by its cause.
async function produce(recipient: string, opts: { type?: string; fail?: boolean } = {}) {
  const cause = `c-${++causes}`;
  lastCause = cause;
  try {
    await t.db.transaction(async (tx) => {
      createNotification(tx, {
        recipient,
        type: opts.type ?? "test.caused",
        entity: { kind: "testcause", id: cause },
        payload: { note: "from the test producer" },
      });
      writeEvent(tx, {
        type: "testcause.written",
        entityKind: "testcause",
        entityId: cause,
        actor: { kind: "system" },
      });
      if (opts.fail) throw new Refused("the causing write failed");
    });
  } catch (err) {
    if (err instanceof Refused) return null;
    throw err;
  }
  const [row] = await t.db
    .select()
    .from(notification)
    .where(and(eq(notification.entityKind, "testcause"), eq(notification.entityId, cause)));
  if (!row) throw new Error(`no notification for ${cause}`);
  return row;
}

const json = async <T>(res: Response) => (await res.json()) as T;

type View = {
  id: number;
  type: string;
  entityKind: string | null;
  entityId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
  readAt: string | null;
};
type List = { items: View[]; nextCursor: string | null };

const list = (headers: Record<string, string>, query = "") =>
  t.app.request(`/v1/notifications${query}`, { headers });
const markRead = (headers: Record<string, string>, id: number | string) =>
  t.app.request(`/v1/notifications/${id}/read`, { method: "POST", headers });

type Read = { text: string; ids: number[]; ended: boolean; endedAt: number };

async function readStream(
  res: Response,
  budgetMs: number,
  until?: (ids: number[]) => boolean,
): Promise<Read> {
  if (!res.body) throw new Error("no body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  // Frames that carry a notification; a no-cursor stream's id-only start frame is not one.
  const idsOf = () => [...text.matchAll(/^id: (\d+)\nevent:/gm)].map((m) => Number(m[1]));
  const deadline = Date.now() + budgetMs;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { text, ids: idsOf(), ended: false, endedAt: 0 };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), remaining);
        }),
      ]);
      clearTimeout(timer);
      if (chunk === "timeout") return { text, ids: idsOf(), ended: false, endedAt: 0 };
      if (chunk.done) return { text, ids: idsOf(), ended: true, endedAt: Date.now() };
      text += decoder.decode(chunk.value, { stream: true });
      if (until?.(idsOf())) return { text, ids: idsOf(), ended: false, endedAt: 0 };
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function openStream(headers: Record<string, string>, lastEventId?: number) {
  const res = await t.app.request("/v1/notifications/stream", {
    headers: lastEventId === undefined ? headers : { ...headers, "last-event-id": String(lastEventId) },
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  // Subscribed once the handler has run up to its first await.
  await new Promise((resolve) => setImmediate(resolve));
  return res;
}

const notificationsFor = (principalId: string) =>
  t.db.select().from(notification).where(eq(notification.recipientPrincipalId, principalId));

describe("createNotification", () => {
  it("refuses to run outside a transaction", async () => {
    const driver = await person("nt.pool", "driver");
    expect(() =>
      createNotification(t.db as Db, { recipient: driver.principalId, type: "test.caused" }),
    ).toThrow(/transaction/);
    expect(await notificationsFor(driver.principalId)).toEqual([]);
  });

  it("leaves nothing, and sends nothing, when the causing write rolls back", async () => {
    const driver = await person("nt.rollback", "driver");
    const res = await openStream(driver.headers);
    expect(await produce(driver.principalId, { fail: true })).toBeNull();
    const rolledBack = lastCause;
    const kept = await produce(driver.principalId);
    if (!kept) throw new Error("no notification");
    const read = await readStream(res, 2_000, (ids) => ids.includes(kept.id));
    expect(read.ids).toEqual([kept.id]);
    // Neither the rolled-back notification nor its causing write committed.
    expect((await notificationsFor(driver.principalId)).map((n) => n.id)).toEqual([kept.id]);
    expect(await t.db.select().from(notification).where(eq(notification.entityId, rolledBack))).toEqual([]);
    const caused = await t.db.select().from(events).where(eq(events.entityKind, "testcause"));
    expect(caused.map((e) => e.entityId)).toContain(kept.entityId);
    expect(caused.map((e) => e.entityId)).not.toContain(rolledBack);
  });

  it("commits notifications in id order: a later writer waits for an earlier one to commit", async () => {
    const driver = await person("nt.order", "driver");
    const res = await openStream(driver.headers);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstInserted!: () => void;
    const inserted = new Promise<void>((resolve) => {
      firstInserted = resolve;
    });
    // The first writer's row is inserted at commit; a hook queued after it
    // holds the transaction open between that insert and COMMIT.
    const first = t.db.transaction(async (tx) => {
      createNotification(tx, { recipient: driver.principalId, type: "test.first" });
      beforeCommit(tx, async () => {
        firstInserted();
        await held;
      });
    });
    await inserted;
    // The second writer starts while the first is open, and must not commit
    // ahead of it: a reader at its id would skip the first one forever.
    const second = t.db.transaction(async (tx) => {
      createNotification(tx, { recipient: driver.principalId, type: "test.second" });
    });
    await expect
      .poll(
        async () =>
          (
            await t.pool.query<{ n: string }>(
              "select count(*)::text as n from pg_locks where locktype = 'advisory' and not granted",
            )
          ).rows[0]?.n,
        { timeout: 5_000 },
      )
      .toBe("1");
    expect(await notificationsFor(driver.principalId)).toEqual([]);
    release();
    await Promise.all([first, second]);
    const rows = await notificationsFor(driver.principalId);
    const a = rows.find((r) => r.type === "test.first");
    const b = rows.find((r) => r.type === "test.second");
    if (!a || !b) throw new Error("missing rows");
    expect(b.id).toBeGreaterThan(a.id);
    const read = await readStream(res, 2_000, (ids) => ids.length >= 2);
    expect(read.ids).toEqual([a.id, b.id]);
  });
});

describe("the events lock and the id", () => {
  it("waits for the events lock before it draws an id", async () => {
    const driver = await person("nt.lockfirst", "driver");
    const seq = async () =>
      (
        await t.pool.query<{ v: string }>(
          "select last_value::text || ':' || is_called::text as v from notification_id_seq",
        )
      ).rows[0]?.v;
    const holder = await t.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock($1::bigint)", [EVENTS_WRITE_LOCK]);
      const before = await seq();
      const waiting = t.db.transaction(async (tx) => {
        createNotification(tx, { recipient: driver.principalId, type: "test.lockfirst" });
      });
      await expect
        .poll(
          async () =>
            (
              await t.pool.query<{ n: string }>(
                "select count(*)::text as n from pg_locks where locktype = 'advisory' and not granted",
              )
            ).rows[0]?.n,
          { timeout: 5_000 },
        )
        .toBe("1");
      // Blocked on the lock, and no id drawn yet: an id drawn before the lock
      // could commit after a higher one.
      expect(await seq()).toBe(before);
      await holder.query("commit");
      await waiting;
      const [row] = await notificationsFor(driver.principalId);
      expect(row?.type).toBe("test.lockfirst");
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
  });
});

describe("the bus", () => {
  // A bus over the test database whose loads of one table fail.
  async function busFailing(table: "events" | "notification") {
    const failing = { findFirst: () => Promise.reject(new Error("injected load failure")) };
    const db = {
      query: {
        notification: table === "notification" ? failing : t.db.query.notification,
      },
    } as unknown as Db;
    const bus = await createEventBus(db, t.pool, (id) =>
      table === "events" ? failing.findFirst() : liveEventReader({ db: t.db })(id),
    );
    const gaps = { events: 0, notifications: 0 };
    bus.subscribe(
      () => {},
      () => gaps.events++,
    );
    bus.notifications.subscribe(
      () => {},
      () => gaps.notifications++,
    );
    return { bus, gaps };
  }

  it("ends only the notifications subscribers when a notification fails to load", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { bus, gaps } = await busFailing("notification");
    try {
      await t.pool.query("notify olliefms_notifications, '1'");
      await expect.poll(() => gaps.notifications, { timeout: 3_000 }).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(gaps.events).toBe(0);
    } finally {
      await bus.stop();
      spy.mockRestore();
    }
  });

  it("ends only the events subscribers when an event fails to load", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { bus, gaps } = await busFailing("events");
    try {
      await t.pool.query("notify olliefms_events, '1'");
      await expect.poll(() => gaps.events, { timeout: 3_000 }).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(gaps.notifications).toBe(0);
    } finally {
      await bus.stop();
      spy.mockRestore();
    }
  });

  it("never carries a notification on the events stream", async () => {
    const owner = await person("nt.cross", "owner");
    // On the bus itself, first in line: a leaked row is not shaped as an
    // event, so the stream's own subscriber could throw on it before a frame.
    const carried: string[] = [];
    const unsubscribe = t.eventBus.subscribe((e) => carried.push(e.type));
    const baseline = t.eventBus.subscriberCount();
    const res = await t.app.request("/v1/events/stream", { headers: owner.headers });
    expect(res.status).toBe(200);
    // Subscribed before anything is written, so a leaked row would reach it.
    await expect.poll(() => t.eventBus.subscriberCount(), { timeout: 2_000 }).toBe(baseline + 1);
    // A notification whose entity kind the events stream would show, then an event marker.
    await t.db.transaction(async (tx) => {
      createNotification(tx, {
        recipient: owner.principalId,
        type: "nt.crossed",
        entity: { kind: "nt-cross", id: "n-1" },
      });
    });
    await writeEvent(t.db, {
      type: "nt.marker",
      entityKind: "nt-cross",
      entityId: "e-1",
      actor: { kind: "system" },
    });
    // Read for a fixed window, not only up to the marker: a leaked row could
    // arrive after it.
    const read = await readStream(res, 1_500);
    expect(read.text).toContain("event: nt.marker");
    expect(read.text).not.toContain("nt.crossed");
    unsubscribe();
    expect(carried).toEqual(["nt.marker"]);
  });
});

describe("own notifications only", () => {
  let driver: Person;
  let dispatcher: Person;
  let mine: number;
  let theirs: number;

  beforeAll(async () => {
    driver = await person("nt.driver", "driver");
    dispatcher = await person("nt.dispatcher", "dispatcher");
    const a = await produce(driver.principalId);
    const b = await produce(dispatcher.principalId);
    if (!a || !b) throw new Error("no notification");
    mine = a.id;
    theirs = b.id;
  });

  it("lists the caller's own, for a driver and a dispatcher alike", async () => {
    const d = await list(driver.headers);
    expect(d.status).toBe(200);
    const dl = await json<List>(d);
    expect(dl.items.map((n) => n.id)).toEqual([mine]);
    expect(dl.items[0]).toEqual({
      id: mine,
      type: "test.caused",
      entityKind: "testcause",
      entityId: expect.stringMatching(/^c-\d+$/),
      payload: { note: "from the test producer" },
      title: "test.caused",
      body: "",
      path: "/",
      urgency: "normal",
      createdAt: expect.any(String),
      readAt: null,
      causeEventId: null,
    });
    const x = await json<List>(await list(dispatcher.headers));
    expect(x.items.map((n) => n.id)).toEqual([theirs]);
  });

  it("pages the caller's own with a cursor, and filters unread", async () => {
    const pager = await person("nt.pager", "dispatcher");
    const made: number[] = [];
    for (let i = 0; i < 3; i++) {
      const row = await produce(pager.principalId);
      if (row) made.push(row.id);
      // Someone else's between each, which a page must skip.
      await produce(driver.principalId);
    }
    const first = await json<List>(await list(pager.headers, "?limit=2"));
    expect(first.items.map((n) => n.id)).toEqual(made.slice(0, 2));
    expect(first.nextCursor).not.toBeNull();
    const rest = await json<List>(await list(pager.headers, `?limit=2&cursor=${first.nextCursor}`));
    expect(rest.items.map((n) => n.id)).toEqual(made.slice(2));
    expect(rest.nextCursor).toBeNull();

    expect((await markRead(pager.headers, made[1] as number)).status).toBe(200);
    const unread = await json<List>(await list(pager.headers, "?unread=true"));
    expect(unread.items.map((n) => n.id)).toEqual([made[0], made[2]]);
  });

  it("pages newest first, and refuses a cursor from the other order", async () => {
    const pager = await person("nt.newest", "dispatcher");
    const made: number[] = [];
    for (let i = 0; i < 5; i++) {
      const row = await produce(pager.principalId);
      if (row) made.push(row.id);
      await produce(driver.principalId);
    }
    const want = [...made].reverse();
    const got: number[] = [];
    let cursor: string | null = null;
    do {
      const q: string = cursor ? `&cursor=${cursor}` : "";
      const res: List = await json<List>(await list(pager.headers, `?order=newest&limit=2${q}`));
      got.push(...res.items.map((n) => n.id));
      cursor = res.nextCursor;
      if (cursor) expect((await list(pager.headers, `?cursor=${cursor}`)).status).toBe(400);
    } while (cursor);
    expect(got).toEqual(want);
    const oldest = await json<List>(await list(pager.headers, "?limit=2&order=oldest"));
    expect(oldest.items.map((n) => n.id)).toEqual(made.slice(0, 2));
    expect((await list(pager.headers, `?order=newest&cursor=${oldest.nextCursor}`)).status).toBe(400);
    expect((await list(pager.headers, "?order=desc")).status).toBe(400);
    await expectPages(t.app, pager.headers, "/v1/notifications", 5);
    await expectPages(t.app, pager.headers, "/v1/notifications?order=newest&unread=true", 5);
  });

  it("marks all read up to an id: only the caller's own, and none that came later", async () => {
    const all = await person("nt.markall", "dispatcher");
    const mineIds: number[] = [];
    for (let i = 0; i < 4; i++) mineIds.push((await produce(all.principalId))?.id as number);
    const other = (await produce(driver.principalId))?.id as number;
    const later = (await produce(all.principalId))?.id as number;
    const markAll = (body: unknown, headers: Record<string, string> = {}) =>
      t.app.request("/v1/notifications/read", {
        method: "POST",
        headers: { ...all.headers, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    expect((await markAll({ upTo: other }, { "idempotency-key": "k-all" })).status).toBe(400);
    for (const bad of [
      {},
      { upTo: 0 },
      { upTo: 1.5 },
      { upTo: "9" },
      { upTo: 2 ** 60 },
      { upTo: 1, all: true },
    ])
      expect((await markAll(bad)).status, JSON.stringify(bad)).toBe(400);
    const one = await json<View>(await markRead(all.headers, mineIds[0] as number));
    // An id that is someone else's marks up to it and touches nothing of theirs.
    const res = await markAll({ upTo: other });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ marked: 3 });
    expect(await (await markAll({ upTo: other })).json()).toEqual({ marked: 0 });
    const unread = await json<List>(await list(all.headers, "?unread=true"));
    expect(unread.items.map((n) => n.id)).toEqual([later]);
    const listed = await json<List>(await list(all.headers));
    expect(listed.items[0]?.readAt).toBe(one.readAt);
    const [theirsNow] = await t.db.select().from(notification).where(eq(notification.id, other));
    expect(theirsNow?.readAt).toBeNull();
  });

  it("marks the caller's own read, once, and answers 404 for another's or none", async () => {
    const first = await markRead(driver.headers, mine);
    expect(first.status).toBe(200);
    const view = await json<View>(first);
    expect(view.id).toBe(mine);
    expect(view.readAt).not.toBeNull();
    // Idempotent: the first readAt stays.
    const again = await json<View>(await markRead(driver.headers, mine));
    expect(again.readAt).toBe(view.readAt);

    for (const id of [theirs, 999_999_999, "nope", "1e3", "-1"]) {
      const res = await markRead(driver.headers, id);
      expect(res.status, String(id)).toBe(404);
    }
    const [row] = await t.db.select().from(notification).where(eq(notification.id, theirs));
    expect(row?.readAt).toBeNull();
  });

  it("streams only the caller's own live notifications", async () => {
    const res = await openStream(driver.headers);
    const other = await produce(dispatcher.principalId);
    const own = await produce(driver.principalId);
    if (!other || !own) throw new Error("no notification");
    const read = await readStream(res, 2_000, (ids) => ids.includes(own.id));
    expect(read.ids).toEqual([own.id]);
    expect(read.text).toContain(`id: ${own.id}\nevent: notification\ndata: `);
    expect(read.text).not.toContain("from another");
  });

  it("replays after Last-Event-ID without loss, only the caller's own", async () => {
    const marker = await produce(driver.principalId);
    if (!marker) throw new Error("no notification");
    // Written while no stream is open: someone else's between the caller's own.
    const missed1 = await produce(driver.principalId);
    await produce(dispatcher.principalId, { type: "from another" });
    const missed2 = await produce(driver.principalId);
    if (!missed1 || !missed2) throw new Error("no notification");
    const res = await openStream(driver.headers, marker.id);
    const read = await readStream(res, 2_000, (ids) => ids.includes(missed2.id));
    expect(read.ids).toEqual([missed1.id, missed2.id]);
    expect(read.text).not.toContain("from another");
  });
});

describe("a stream with no cursor", () => {
  it("starts at the caller's own highest id, and replays nothing before it", async () => {
    const owner = await person("nt.start", "dispatcher");
    const other = await person("nt.start.other", "dispatcher");
    const own = await produce(owner.principalId);
    // Someone else's, with a higher id: the start is the caller's own head.
    const theirs = await produce(other.principalId);
    if (!own || !theirs) throw new Error("no notification");
    expect(theirs.id).toBeGreaterThan(own.id);
    const res = await openStream(owner.headers);
    const read = await readStream(res, 1_000);
    expect(read.text.startsWith(`id: ${own.id}\n\n`)).toBe(true);
    expect(read.ids).toEqual([]);
  });

  it("starts at 0 for a caller with none, which resumes from the start", async () => {
    const empty = await person("nt.start.empty", "dispatcher");
    const res = await openStream(empty.headers);
    const read = await readStream(res, 1_000);
    expect(read.text.startsWith("id: 0\n\n")).toBe(true);
    const first = await produce(empty.principalId);
    if (!first) throw new Error("no notification");
    const resumed = await readStream(await openStream(empty.headers, 0), 2_000, (ids) =>
      ids.includes(first.id),
    );
    expect(resumed.ids).toEqual([first.id]);
  });
});

describe("the stream's replay query", () => {
  it("filters to the caller in SQL, before visible() sees a row", async () => {
    const a = await person("nt.sql.a", "driver");
    const b = await person("nt.sql.b", "dispatcher");
    const before = (
      await t.db.execute<{ m: string }>(sql`select coalesce(max(id), 0)::text as m from notification`)
    ).rows[0]?.m;
    const own = await produce(a.principalId);
    await produce(b.principalId);
    if (!own) throw new Error("no notification");
    const principal = {
      kind: "token" as const,
      principalId: a.principalId,
      label: "user" as const,
      issuer: BUILTIN_ISSUER,
      subject: a.userId,
      clientId: "client",
      displayName: "a",
      scopes: [SCOPE.notificationsRead],
      expiresAt: new Date(Date.now() + 60_000),
    };
    const source = notificationSource(t, principal);
    const rows = await source.page(Number(before), 500);
    expect(rows.map((r) => r.id)).toEqual([own.id]);
  });
});

describe("mark-read", () => {
  it("refuses an Idempotency-Key with 400 and changes nothing", async () => {
    const d = await person("nt.idem", "driver");
    const row = await produce(d.principalId);
    if (!row) throw new Error("no notification");
    const res = await t.app.request(`/v1/notifications/${row.id}/read`, {
      method: "POST",
      headers: { ...d.headers, "idempotency-key": "k-read" },
    });
    expect(res.status).toBe(400);
    const [stored] = await t.db.select().from(notification).where(eq(notification.id, row.id));
    expect(stored?.readAt).toBeNull();
  });

  it("writes nothing when the notification is already read", async () => {
    const d = await person("nt.reread", "driver");
    const row = await produce(d.principalId);
    if (!row) throw new Error("no notification");
    const version = async () =>
      (await t.db.execute<{ x: string }>(sql`select xmin::text as x from notification where id = ${row.id}`))
        .rows[0]?.x;
    expect((await markRead(d.headers, row.id)).status).toBe(200);
    const after = await version();
    const again = await markRead(d.headers, row.id);
    expect(again.status).toBe(200);
    expect(await version()).toBe(after);
  });
});

describe("scopes", () => {
  it("refuses a token without notifications:read, naming it", async () => {
    await createUser(t, { username: "nt.narrow", password: PASSWORD, roles: ["owner"] });
    const { headers } = await accessTokenFor(t, "nt.narrow", [SCOPE.eventsRead]);
    for (const path of ["/v1/notifications", "/v1/notifications/stream"]) {
      const res = await t.app.request(path, { headers });
      expect(res.status, path).toBe(403);
      expect((await json<{ requiredScope: string }>(res)).requiredScope).toBe("olliefms:notifications:read");
    }
  });

  it("refuses mark-read without notifications:write, naming it", async () => {
    const reader = await person("nt.readonly", "driver");
    const row = await produce(reader.principalId);
    if (!row) throw new Error("no notification");
    const { headers } = await accessTokenFor(t, "nt.readonly", [SCOPE.notificationsRead]);
    const res = await markRead(headers, row.id);
    expect(res.status).toBe(403);
    expect((await json<{ requiredScope: string }>(res)).requiredScope).toBe("olliefms:notifications:write");
    const [stored] = await t.db.select().from(notification).where(eq(notification.id, row.id));
    expect(stored?.readAt).toBeNull();
  });

  it("refuses a truck device on every route: its bundle holds no notifications scope", async () => {
    const owner = await person("nt.device.owner", "owner");
    const { device, secret } = await enrol(t, owner.headers);
    const { headers } = await unlock(t.app, device.id, secret);
    // Even one addressed to the device's own principal.
    const row = await produce(device.id);
    if (!row) throw new Error("no notification");
    const cases: Array<[string, string, string]> = [
      ["GET", "/v1/notifications", "olliefms:notifications:read"],
      ["GET", "/v1/notifications/stream", "olliefms:notifications:read"],
      ["POST", `/v1/notifications/${row.id}/read`, "olliefms:notifications:write"],
    ];
    for (const [method, path, scope] of cases) {
      const res = await t.app.request(path, { method, headers });
      expect(res.status, path).toBe(403);
      expect((await json<{ requiredScope: string }>(res)).requiredScope).toBe(scope);
    }
  });

  it("has no scope for any particular notification", () => {
    expect(ALL_SCOPES.filter((s) => s.startsWith("notifications:"))).toEqual([
      "notifications:read",
      "notifications:write",
    ]);
  });
});

describe("the notifications stream follows the events-stream rules", () => {
  it("ends within one heartbeat of the principal being disabled", async () => {
    const driver = await person("nt.disable", "driver");
    const res = await openStream(driver.headers);
    await setStatus(t.db, driver.principalId, "disabled");
    const started = Date.now();
    const read = await readStream(res, 2_000);
    expect(read.ended).toBe(true);
    expect(read.endedAt - started).toBeLessThanOrEqual(CLOSE_BUDGET_MS);
    expect(read.text).not.toContain("event: error");
    expect((await t.app.request("/v1/notifications/stream", { headers: driver.headers })).status).toBe(403);
  });

  it("answers 400 to a bad Last-Event-ID, on HEAD as on GET", async () => {
    const driver = await person("nt.badcursor", "driver");
    for (const method of ["GET", "HEAD"]) {
      const res = await t.app.request("/v1/notifications/stream", {
        method,
        headers: { ...driver.headers, "last-event-id": "x" },
      });
      expect(res.status, method).toBe(400);
    }
  });

  it("in external mode, ends at the token's exp with no leeway and refuses one past it", async () => {
    const ext = externalApp(t, local.issuer, {}, { sseHeartbeatMs: HEARTBEAT_MS });
    const principalId = await provision(t, local.issuer, "nt-ext");
    local.now = Date.now();
    const exp = Math.floor(Date.now() / 1000) + 2;
    const scope = "olliefms:notifications:read";
    const short = await local.sign({ claims: { sub: "nt-ext", exp, scope } });
    const headers = { authorization: `Bearer ${short}` };
    const res = await ext.request("/v1/notifications/stream", { headers });
    expect(res.status).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    const row = await produce(principalId);
    if (!row) throw new Error("no notification");
    const read = await readStream(res, 4_000);
    expect(read.ended).toBe(true);
    expect(read.endedAt).toBeGreaterThanOrEqual(exp * 1000);
    expect(read.endedAt).toBeLessThan(exp * 1000 + CLOSE_BUDGET_MS);
    expect(read.ids).toEqual([row.id]);
    expect((await ext.request("/v1/notifications/stream", { headers })).status).toBe(401);
  });
});

describe("the table", () => {
  it("takes any type: there is no catalog", async () => {
    const driver = await person("nt.free", "driver");
    const row = await produce(driver.principalId, { type: "anything at all, even unknown" });
    expect(row?.type).toBe("anything at all, even unknown");
    const checks = await t.db.execute<{ conname: string }>(
      sql`select conname from pg_constraint where conrelid = 'notification'::regclass and contype = 'c'`,
    );
    expect(checks.rows).toEqual([]);
  });

  it("references a principal, never a user", async () => {
    const fk = await t.db.execute<{ target: string }>(
      sql`select confrelid::regclass::text as target from pg_constraint
          where conrelid = 'notification'::regclass and contype = 'f'
            and confrelid <> 'tenant'::regclass`,
    );
    expect(fk.rows).toEqual([{ target: "principal" }]);
  });
});
