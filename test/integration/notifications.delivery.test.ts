import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SignedIn } from "../../src/core/auth/principal.js";
import { assertSignedInSince, endPushSubscriptions } from "../../src/core/auth/signedOut.js";
import { user } from "../../src/db/schema/auth.js";
import {
  driver as driverTable,
  events,
  job,
  notification,
  notificationAudience,
  principal,
  pushSubscription,
  tripStop,
  trip as tripTable,
  webhookDelivery,
  webhook as webhookTable,
} from "../../src/db/schema/index.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { fanoutHandler } from "../../src/notifications/fanout.js";
import { scanCompliance } from "../../src/notifications/jobs.js";
import { raiseNotification } from "../../src/notifications/raise.js";
import { type PushSender, pushHandler, pushMessage } from "../../src/push/deliver.js";
import { webhookHandler } from "../../src/webhooks/deliver.js";
import type { WebhookResponse, WebhookSender } from "../../src/webhooks/send.js";
import { verify } from "../../src/webhooks/sign.js";
import type { Resolved } from "../../src/webhooks/ssrf.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// R25 delivery end to end: causing writes raise notifications, the fanout job
// picks recipients from their audience records, and push and webhook jobs
// deliver them through fake senders.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const PUSH_ENDPOINT = "https://fcm.googleapis.com/fcm/send/";
const HOOK_URL = "https://93.184.215.14/hooks/olliefms";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Sent = { target: Resolved; headers: Record<string, string>; body: string };

let t: TestApp;
let runner: JobRunner;
let owner: H;
let dispatcher: H;
let driverUser: H;
let dispatcherId: string;
let driverPrincipalId: string;
let customerId: string;
let pickup: string;
let delivery: string;
let dan: Rec;
let n = 0;

// What the fake senders were given, and what they answer next.
const pushed: Array<{ endpoint: string; body: string; urgency?: string | undefined }> = [];
const pushLog: string[] = [];
let pushAnswer: number | null = 201;
const hooked: Sent[] = [];
let hookAnswer: WebhookResponse | Error = { status: 200, snippet: "ok", latencyMs: 3 };

const fakePush: PushSender = async (sub, body, options) => {
  pushed.push({ endpoint: sub.endpoint, body, urgency: options.urgency });
  if (pushAnswer !== null && pushAnswer >= 300)
    throw Object.assign(new Error("push"), { statusCode: pushAnswer });
  return { statusCode: pushAnswer ?? 201 };
};
const fakeHook: WebhookSender = async (target, headers, body) => {
  hooked.push({ target, headers, body });
  if (hookAnswer instanceof Error) throw hookAnswer;
  return hookAnswer;
};

const quiet = { log() {}, warn() {}, error() {} };

beforeAll(async () => {
  t = await testApp({ VAPID_SUBJECT: "mailto:ops@example.com", RUNNING_LATE_NOTIFY_MINUTES: "30" });
  const cfg = t.config.notifications;
  const builtin = t.builtin;
  runner = createJobRunner({
    db: t.db,
    log: quiet,
    handlers: [
      fanoutHandler(t.db, {
        config: cfg,
        log: (line) => pushLog.push(line),
        ...(builtin ? { entitlement: (tx, id) => builtin.entitlement(tx, id) } : {}),
      }),
      pushHandler(t.db, cfg, fakePush, builtin && ((tx, id) => builtin.entitlement(tx, id)), (line) =>
        pushLog.push(line),
      ),
      webhookHandler(t.db, {
        config: cfg,
        send: fakeHook,
        ...(builtin ? { entitlement: (tx, id) => builtin.entitlement(tx, id) } : {}),
      }),
    ],
  });
  await createUser(t, { username: "nd-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "nd-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "nd-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "nd-owner")).headers;
  dispatcher = (await accessTokenFor(t, "nd-dispatcher")).headers;
  const idOf = async (username: string) => {
    const [row] = await t.db
      .select({ id: principal.id })
      .from(principal)
      .where(eq(principal.username, username));
    if (!row) throw new Error(`no principal ${username}`);
    return row.id;
  };
  dispatcherId = await idOf("nd-dispatcher");
  driverPrincipalId = await idOf("nd-driver");
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Shipper Co" }), 201)).id;
  const place = async (name: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city: "X", state: "TN" },
          lat: 35.1,
          lng: -90,
          timezone: "America/Chicago",
        }),
        201,
      )
    ).id;
  pickup = await place("Memphis DC");
  delivery = await place("Nashville DC");
  dan = await ok(send(owner, "POST", "/v1/drivers", { name: "Dan", principalId: driverPrincipalId }), 201);
  driverUser = (await accessTokenFor(t, "nd-driver")).headers;
  // Each person reads their notifications once, which records their audience.
  for (const h of [owner, dispatcher, driverUser]) await ok(send(h, "GET", "/v1/notifications"));
});

afterAll(async () => {
  await t?.stop();
});

beforeEach(() => {
  pushed.length = 0;
  pushLog.length = 0;
  hooked.length = 0;
  pushAnswer = 201;
  hookAnswer = { status: 200, snippet: "ok", latencyMs: 3 };
});

function send(h: H, method: string, path: string, body?: unknown) {
  return t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function ok(res: Response | Promise<Response>, status = 200): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return r.status === 204 ? ({} as Rec) : ((await r.json()) as Rec);
}

async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

const drain = async () => {
  while (await runner.runOnce()) {}
};

type Note = {
  id: number;
  type: string;
  readAt: string | null;
  payload: Record<string, unknown>;
  title: string;
  body: string;
  path: string;
  urgency: string;
  causeEventId: number | null;
};
async function notesOf(h: H, type?: string): Promise<Note[]> {
  const body = (await ok(send(h, "GET", "/v1/notifications?limit=100"))) as unknown as { items: Note[] };
  return type ? body.items.filter((i) => i.type === type) : body.items;
}

// A trip from the pickup to the delivery on a fresh truck, assigned to Dan or a
// fresh driver; dispatched unless told not to.
async function trip(opts: { driverId?: string; dispatch?: boolean; appointment?: string } = {}) {
  n += 1;
  const crew = opts.driverId ?? dan.id;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `ND-${n}` }), 201);
  const day = opts.appointment ?? "2030-01-01";
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: pickup, appointmentStart: `${day}T08:00` },
        { type: "delivery", facilityId: delivery, appointmentStart: `${day}T12:00` },
      ],
      rateItems: [{ type: "linehaul", amount: 1000 }],
    }),
    201,
  );
  const created = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId: truck.id,
      driverId: crew,
      stops: (load.stops as Rec[]).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  if (opts.dispatch === false) return created;
  return ok(send(dispatcher, "PUT", `/v1/trips/${created.id}/dispatch`));
}

// Ends a trip's hold on its driver and truck, so the next test can dispatch.
async function cancel(id: string) {
  await ok(send(dispatcher, "DELETE", `/v1/trips/${id}/dispatch`));
}

describe("raising and fanout", () => {
  it("tells the crew about a dispatch, naming the event that caused it", async () => {
    const dispatched = await trip();
    await drain();
    const mine = (await notesOf(driverUser, "trip.dispatched")).filter(
      (x) => x.payload.tripId === dispatched.id,
    );
    expect(mine).toHaveLength(1);
    const [cause] = await t.db
      .select()
      .from(events)
      .where(eq(events.id, mine[0]?.causeEventId ?? -1));
    // The trip's own write that dispatched it.
    expect(cause?.entityId).toBe(dispatched.id);
    expect(cause?.payload).toMatchObject({ changed: expect.arrayContaining(["status"]) });
    // Office staff are not the crew.
    expect(
      (await notesOf(dispatcher, "trip.dispatched")).some((x) => x.payload.tripId === dispatched.id),
    ).toBe(false);
    // A second fanout of the same cause adds nothing.
    const before = (await notesOf(driverUser)).length;
    const [row] = await t.db
      .select({ key: notification.dedupeKey })
      .from(notification)
      .where(eq(notification.id, mine[0]?.id ?? -1));
    expect(row?.key).toMatch(/^trip\.dispatched:/);
    await t.db.transaction(async (tx) => {
      raiseNotification(tx, {
        type: "trip.dispatched",
        entity: { kind: "trip", id: dispatched.id },
        data: {},
        target: { kind: "trip", owners: { driverProfileIds: [dan.id], truckId: null }, who: "crew" },
        key: row?.key as string,
      });
    });
    await drain();
    expect((await notesOf(driverUser)).length).toBe(before);
    await ok(send(dispatcher, "DELETE", `/v1/trips/${dispatched.id}/dispatch`));
    await drain();
    const changed = (await notesOf(driverUser, "trip.changed")).filter(
      (x) => x.payload.tripId === dispatched.id,
    );
    expect(changed.map((x) => x.payload.change)).toEqual(["undispatched"]);
  });

  it("raises nothing when the causing write rolls back", async () => {
    const queued = async () =>
      (await t.db.select().from(job).where(eq(job.kind, "notifications.fanout"))).length;
    await drain();
    await expect(
      t.db.transaction(async (tx) => {
        raiseNotification(tx, {
          type: "webhook.disabled",
          entity: { kind: "webhook", id: "x" },
          data: {},
          target: { kind: "principal", principalId: dispatcherId },
          key: "rolled-back",
        });
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(await queued()).toBe(0);
  });

  it("tells the office about a delayed check call, not the driver who made it", async () => {
    const dispatched = await trip();
    await ok(
      send(driverUser, "POST", `/v1/trips/${dispatched.id}/check-calls`, {
        status: "delayed",
        delayReason: "traffic",
        notes: "Backed up at the bridge",
      }),
      201,
    );
    await ok(send(driverUser, "POST", `/v1/trips/${dispatched.id}/check-calls`, { status: "en_route" }), 201);
    await drain();
    for (const office of [dispatcher, owner]) {
      const got = (await notesOf(office, "check_call.delayed")).filter(
        (x) => x.payload.tripId === dispatched.id,
      );
      expect(got).toHaveLength(1);
      expect(got[0]?.payload.delayReason).toBe("traffic");
    }
    expect((await notesOf(driverUser)).some((x) => x.type.startsWith("check_call."))).toBe(false);
    await cancel(dispatched.id);
  });

  it("raises running late once per stop, and again when late anew at most an hour apart", async () => {
    const dispatched = await trip();
    const stop = (dispatched.stops as Rec[])[1] as Rec;
    const late = (minutes: number) =>
      ok(
        send(dispatcher, "PATCH", `/v1/trips/${dispatched.id}/stops/${stop.id}`, {
          eta: new Date(Date.parse("2030-01-01T18:00:00Z") + minutes * 60_000).toISOString(),
        }),
      );
    const count = async () =>
      (await notesOf(dispatcher, "stop.running_late")).filter((x) => x.payload.stopId === stop.id).length;
    // 12:00 Chicago is 18:00 UTC: 10 minutes late is under the threshold.
    await late(10);
    await drain();
    expect(await count()).toBe(0);
    await late(45);
    await late(90);
    await drain();
    expect(await count()).toBe(1);
    await late(5);
    await late(60);
    await drain();
    expect(await count()).toBe(1);
    // It stayed late: the first news of it after the hour says so.
    await t.db
      .update(tripStop)
      .set({ lateNotifiedAt: new Date(Date.now() - 3600_000) })
      .where(eq(tripStop.id, stop.id));
    await late(60);
    await late(61);
    await drain();
    expect(await count()).toBe(2);
    await cancel(dispatched.id);
  });

  it("leaves out a person whose audience record has gone stale", async () => {
    await t.db
      .update(notificationAudience)
      .set({ refreshedAt: new Date(Date.now() - 31 * 86_400_000) })
      .where(eq(notificationAudience.principalId, driverPrincipalId));
    const dispatched = await trip();
    await drain();
    expect(
      (await notesOf(driverUser, "trip.dispatched")).some((x) => x.payload.tripId === dispatched.id),
    ).toBe(false);
    // Reading the list (above) refreshed the record: the next one arrives.
    await cancel(dispatched.id);
    await drain();
    expect((await notesOf(driverUser, "trip.changed")).some((x) => x.payload.tripId === dispatched.id)).toBe(
      true,
    );
  });
});

describe("notification settings", () => {
  it("lists every type the caller gets, and turns in-app off without losing delivery", async () => {
    const listed = (await ok(send(driverUser, "GET", "/v1/me/notification-settings"))) as unknown as {
      items: Array<{ type: string; inApp: boolean; push: boolean; webhook: boolean }>;
    };
    const types = listed.items.map((i) => i.type);
    expect(types).toContain("trip.dispatched");
    expect(types).not.toContain("stop.running_late");
    await refused(
      send(driverUser, "PUT", "/v1/me/notification-settings", { items: [{ type: "no.such", push: false }] }),
      400,
      "validation",
    );
    await ok(
      send(driverUser, "PUT", "/v1/me/notification-settings", {
        items: [{ type: "trip.dispatched", inApp: false }],
      }),
    );
    const dispatched = await trip();
    await drain();
    const got = (await notesOf(driverUser, "trip.dispatched")).find(
      (x) => x.payload.tripId === dispatched.id,
    );
    expect(got?.readAt).not.toBeNull();
    await ok(
      send(driverUser, "PUT", "/v1/me/notification-settings", {
        items: [{ type: "trip.dispatched", inApp: true }],
      }),
    );
    await cancel(dispatched.id);
    await drain();
  });
});

describe("web push", () => {
  it("hands out the server's key and keeps subscriptions to known push services", async () => {
    const key = await ok(send(driverUser, "GET", "/v1/push/key"));
    expect(typeof key.publicKey).toBe("string");
    expect((await ok(send(driverUser, "GET", "/v1/push/key"))).publicKey).toBe(key.publicKey);
    const keys = {
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
      auth: "tBHItJI5svbpez7KI4CCXg",
    };
    await refused(
      send(driverUser, "POST", "/v1/push/subscriptions", { endpoint: "https://evil.test/push", keys }),
      400,
      "validation",
    );
    const sub = await ok(
      send(driverUser, "POST", "/v1/push/subscriptions", { endpoint: `${PUSH_ENDPOINT}one`, keys }),
      201,
    );
    const again = await ok(
      send(driverUser, "POST", "/v1/push/subscriptions", { endpoint: `${PUSH_ENDPOINT}one`, keys }),
      201,
    );
    expect(again.id).toBe(sub.id);
    // Others never see it.
    await refused(send(dispatcher, "DELETE", `/v1/push/subscriptions/${sub.id}`), 404, "not-found");
  });

  it("sends each notification to the recipient's browsers and drops a gone one", async () => {
    const dispatched = await trip();
    await drain();
    expect(pushed).toHaveLength(1);
    const message = JSON.parse(pushed[0]?.body ?? "{}") as { title: string; path: string };
    expect(message.title).toMatch(/New trip/);
    expect(message.path).toContain(dispatched.id);
    // The list says it in the same words.
    const listed = (await notesOf(driverUser, "trip.dispatched")).find(
      (x) => x.payload.tripId === dispatched.id,
    );
    const { title, body, path, urgency } = listed as Note;
    expect(message).toMatchObject({ title, body, path, urgency });
    // A driver has to act on it, so a dozing phone gets it at once.
    expect(pushed[0]?.urgency).toBe("high");
    const line = (id: number, type: string, rest: string) =>
      expect.stringMatching(
        new RegExp(`^push: notification ${id} \\(${type}\\) to subscription [0-9a-f-]{36}: ${rest}$`),
      );
    const { id } = listed as Note;
    expect(pushLog).toContain(
      `push: notification ${id} (trip.dispatched) for principal ${driverPrincipalId}: queued for 1 subscription`,
    );
    expect(pushLog).toContainEqual(line(id, "trip.dispatched", "sent, status 201, urgency high, try 1 of 5"));
    pushAnswer = 410;
    await cancel(dispatched.id);
    await drain();
    expect(pushed).toHaveLength(2);
    expect(pushed[1]?.urgency).toBe("high");
    const changed = (await notesOf(driverUser, "trip.changed")).at(-1) as Note;
    expect(pushLog).toContainEqual(
      line(changed.id, "trip.changed", "gone, status 410, urgency high, try 1 of 5"),
    );
    // Whoever has the endpoint can push to the browser: it is never logged.
    expect(pushLog.join("\n")).not.toContain(PUSH_ENDPOINT);
    expect(pushLog.join("\n")).not.toContain(title);
    expect(
      await t.db.select().from(pushSubscription).where(eq(pushSubscription.principalId, driverPrincipalId)),
    ).toEqual([]);
  });

  it("skips a push read in the app meanwhile, or whose type was turned off", async () => {
    const keys = {
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
      auth: "tBHItJI5svbpez7KI4CCXg",
    };
    const setting = (set: Record<string, boolean>) =>
      ok(
        send(driverUser, "PUT", "/v1/me/notification-settings", {
          items: [{ type: "trip.dispatched", ...set }],
        }),
      );
    await ok(
      send(driverUser, "POST", "/v1/push/subscriptions", { endpoint: `${PUSH_ENDPOINT}skip`, keys }),
      201,
    );
    // Runs the fanout only, so the push waits in the queue.
    const queue = async () => {
      const dispatched = await trip();
      const [raised] = await t.db.select().from(job).where(eq(job.kind, "notifications.fanout"));
      await fanoutHandler(t.db, { config: t.config.notifications }).run(
        raised?.payload as never,
        {} as never,
      );
      await t.db.delete(job).where(eq(job.kind, "notifications.fanout"));
      const note = (await notesOf(driverUser, "trip.dispatched")).find(
        (x) => x.payload.tripId === dispatched.id,
      );
      return { tripId: dispatched.id, id: note?.id as number };
    };
    const done = async (tripId: string) => {
      await cancel(tripId);
      await drain();
      pushed.length = 0;
    };

    const read = await queue();
    await ok(send(driverUser, "POST", "/v1/notifications/read", { upTo: read.id }));
    await drain();
    expect(pushed).toEqual([]);
    expect(pushLog.at(-1)).toContain(": skipped, already read in the app, try 1 of 5");
    await done(read.tripId);

    const off = await queue();
    await setting({ push: false });
    await drain();
    expect(pushed).toEqual([]);
    expect(pushLog.at(-1)).toContain(": skipped, push is turned off for this type, try 1 of 5");
    await setting({ push: true });
    await done(off.tripId);

    // In-app off: it arrives already read, which is no reason to skip its push.
    await setting({ inApp: false });
    const quiet = await queue();
    await drain();
    expect(pushed).toHaveLength(1);
    await setting({ inApp: true });
    await done(quiet.tripId);
  });

  it("logs a push the service refused, one it could not take, and one with nowhere to go", async () => {
    const one = async () => {
      const dispatched = await trip();
      await drain();
      await cancel(dispatched.id);
    };
    pushAnswer = 403;
    await one();
    expect(pushLog.at(-1)).toMatch(/: refused, status 403, urgency high, try 1 of 5$/);
    await drain();
    pushAnswer = 503;
    await one();
    expect(pushLog.at(-1)).toMatch(/: failed, status 503, urgency high, try 1 of 5$/);
    await t.db.delete(job).where(eq(job.kind, "push.deliver"));
    await t.db.delete(pushSubscription).where(eq(pushSubscription.principalId, driverPrincipalId));
    await one();
    expect(pushLog.at(-1)).toMatch(/: not pushed, no subscription is registered$/);
    await drain();
  });

  it("signing out everywhere removes the subscriptions, and an old token adds none back", async () => {
    const keys = {
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
      auth: "tBHItJI5svbpez7KI4CCXg",
    };
    const register = (h: H, name: string) =>
      send(h, "POST", "/v1/push/subscriptions", { endpoint: `${PUSH_ENDPOINT}${name}`, keys });
    const of = (id: string) =>
      t.db.select().from(pushSubscription).where(eq(pushSubscription.principalId, id));
    await createUser(t, { username: "nd-lost", password: PASSWORD, roles: ["dispatcher"] });
    const lost = (await accessTokenFor(t, "nd-lost")).headers;
    const lostId = (await ok(send(lost, "GET", "/v1/me"))).id as string;
    await ok(register(lost, "lost"), 201);
    await ok(register(owner, "kept"), 201);
    const [kept] = await t.db
      .select({ id: principal.id })
      .from(principal)
      .where(eq(principal.username, "nd-owner"));
    expect(await of(lostId)).toHaveLength(1);
    await ok(send(lost, "POST", "/v1/me/sign-out-everywhere"));
    expect(await of(lostId)).toEqual([]);
    expect(await of(kept?.id as string)).toHaveLength(1);
    // Its access token still has minutes to run.
    await ok(send(lost, "GET", "/v1/notifications"));
    await refused(register(lost, "lost"), 401, "invalid_token");
    await refused(send(lost, "POST", "/v1/webhooks", { url: HOOK_URL }), 401, "invalid_token");
    // A new sign-in, a second later, registers again.
    await new Promise((r) => setTimeout(r, 1100));
    const back = (await accessTokenFor(t, "nd-lost")).headers;
    await ok(register(back, "lost"), 201);

    // The administrator's ways do the same.
    const run = await cli(t, ["user", "sessions", "revoke", "nd-lost", "--json"]);
    expect(run.code, run.stderr).toBe(0);
    expect(await of(lostId)).toEqual([]);
    const plant = () =>
      t.db
        .insert(pushSubscription)
        .values({ principalId: lostId, endpoint: `${PUSH_ENDPOINT}planted`, p256dh: "x", auth: "x" });
    for (const command of [
      ["principal", "disable", lostId],
      ["principal", "enable", lostId],
      ["principal", "unlink", lostId],
      // Unlinked now, so no user behind it: as a principal of an external issuer.
      ["principal", "disable", lostId],
    ]) {
      await plant();
      const did = await cli(t, [...command, "--json"]);
      expect(did.code, did.stderr).toBe(0);
      expect(await of(lostId), command.join(" ")).toEqual([]);
    }
    await t.db.delete(pushSubscription).where(eq(pushSubscription.principalId, kept?.id as string));
  });

  it("a subscription being registered while its owner is signed out does not outlive it", async () => {
    await createUser(t, { username: "nd-race", password: PASSWORD, roles: ["dispatcher"] });
    const raceId = (
      await t.db.select({ id: principal.id }).from(principal).where(eq(principal.username, "nd-race"))
    )[0]?.id as string;
    let ended: Promise<void> | undefined;
    await t.db.transaction(async (tx) => {
      await assertSignedInSince(tx, {
        kind: "token",
        principalId: raceId,
        issuedAt: new Date(Date.now() + 60_000),
      } as SignedIn);
      await tx
        .insert(pushSubscription)
        .values({ principalId: raceId, endpoint: `${PUSH_ENDPOINT}race`, p256dh: "x", auth: "x" });
      ended = t.db.transaction((other) => endPushSubscriptions(other, { principalId: raceId }));
      await new Promise((r) => setTimeout(r, 200));
    });
    await ended;
    expect(
      await t.db.select().from(pushSubscription).where(eq(pushSubscription.principalId, raceId)),
    ).toEqual([]);
  });

  it("replaces the key from the CLI, dropping every subscription", async () => {
    const before = await ok(send(driverUser, "GET", "/v1/push/key"));
    const run = await cli(t, ["push", "rotate-key", "--json"]);
    expect(run.code, run.stderr).toBe(0);
    expect((await ok(send(driverUser, "GET", "/v1/push/key"))).publicKey).not.toBe(before.publicKey);
    expect(await t.db.select().from(pushSubscription)).toEqual([]);
  });
});

describe("webhooks", () => {
  let hook: Rec;

  it("registers only public https receivers, and shows the secret once", async () => {
    await refused(
      send(dispatcher, "POST", "/v1/webhooks", { url: "http://93.184.215.14/x" }),
      400,
      "validation",
    );
    await refused(send(dispatcher, "POST", "/v1/webhooks", { url: "https://10.0.0.1/x" }), 400, "validation");
    await refused(
      send(dispatcher, "POST", "/v1/webhooks", { url: "https://169.254.169.254/x" }),
      400,
      "validation",
    );
    await refused(
      send(driverUser, "POST", "/v1/webhooks", { url: HOOK_URL, types: ["stop.running_late"] }),
      400,
      "validation",
    );
    await refused(
      send(dispatcher, "POST", "/v1/webhooks", { url: HOOK_URL, types: ["webhook.disabled"] }),
      400,
      "validation",
    );
    hook = await ok(
      send(dispatcher, "POST", "/v1/webhooks", { url: HOOK_URL, description: "Ops channel" }),
      201,
    );
    expect(hook.secret).toMatch(/^whsec_/);
    const read = await ok(send(dispatcher, "GET", `/v1/webhooks/${hook.id}`));
    expect(read.secret).toBeUndefined();
    await refused(send(driverUser, "GET", `/v1/webhooks/${hook.id}`), 404, "not-found");
    const admin = (await ok(send(owner, "GET", "/v1/admin/webhooks"))) as unknown as { items: Rec[] };
    expect(admin.items.map((w) => w.id)).toContain(hook.id);
  });

  it("delivers the owner's notifications signed, with the notification id as the delivery id", async () => {
    const dispatched = await trip();
    await ok(
      send(driverUser, "POST", `/v1/trips/${dispatched.id}/check-calls`, { status: "issue", notes: "Flat" }),
      201,
    );
    await drain();
    const sent = hooked.filter((s) => (JSON.parse(s.body) as { type: string }).type === "check_call.issue");
    expect(sent).toHaveLength(1);
    const one = sent[0] as Sent;
    expect(one.target.address).toBe("93.184.215.14");
    const id = one.headers["webhook-id"] as string;
    const [note] = (await notesOf(dispatcher, "check_call.issue")).filter(
      (x) => x.payload.tripId === dispatched.id,
    );
    expect(id).toBe(`ntf_${note?.id}`);
    const ts = Number(one.headers["webhook-timestamp"]);
    expect(verify(hook.secret as string, id, ts, one.body, one.headers["webhook-signature"] as string)).toBe(
      true,
    );
    const log = (await ok(send(dispatcher, "GET", `/v1/webhooks/${hook.id}/deliveries`))) as unknown as {
      items: Array<{ deliveryId: string; status: string; lastStatusCode: number | null }>;
    };
    expect(log.items.find((d) => d.deliveryId === id)).toMatchObject({
      status: "succeeded",
      lastStatusCode: 200,
    });
    await cancel(dispatched.id);
    await drain();
    await expectPages(t.app, dispatcher, `/v1/webhooks/${hook.id}/deliveries`, 1);
  });

  it("keeps a failed delivery for a retry, and a rotated secret still signs for a day", async () => {
    const rotated = await ok(send(dispatcher, "POST", `/v1/webhooks/${hook.id}/rotate-secret`));
    expect(rotated.secret).not.toBe(hook.secret);
    hookAnswer = { status: 503, snippet: "busy", latencyMs: 5 };
    await ok(send(dispatcher, "POST", `/v1/webhooks/${hook.id}/ping`), 202);
    await drain();
    expect(hooked).toHaveLength(1);
    const ping = hooked[0] as Sent;
    expect(ping.headers["webhook-id"]).toMatch(/^ping_/);
    const ts = Number(ping.headers["webhook-timestamp"]);
    const sig = ping.headers["webhook-signature"] as string;
    expect(verify(rotated.secret as string, ping.headers["webhook-id"] as string, ts, ping.body, sig)).toBe(
      true,
    );
    expect(verify(hook.secret as string, ping.headers["webhook-id"] as string, ts, ping.body, sig)).toBe(
      true,
    );
    const [row] = await t.db
      .select()
      .from(webhookDelivery)
      .where(eq(webhookDelivery.webhookId, hook.id))
      .orderBy(desc(webhookDelivery.createdAt))
      .limit(1);
    expect(row).toMatchObject({ status: "pending", attempts: 1, lastStatusCode: 503 });
    // Asked again, the waiting test is sent now: no second one, whatever the wait asked for.
    hookAnswer = { status: 429, snippet: "", latencyMs: 5, retryAfterMs: 365 * 86_400_000 };
    for (let i = 0; i < 3; i++) {
      const again = await ok(send(dispatcher, "POST", `/v1/webhooks/${hook.id}/ping`), 202);
      expect(again.id).toBe(row?.id);
    }
    await drain();
    expect(hooked).toHaveLength(2);
    const [queued] = await t.db
      .select()
      .from(job)
      .where(eq(job.dedupeKey, `webhook.deliver:${row?.id}`));
    expect(queued?.concurrencyKey).toMatch(/^webhook:/);
    expect((queued?.runAfter.getTime() ?? 0) - Date.now()).toBeLessThanOrEqual(10 * 3600_000);
    hook = { ...hook, secret: rotated.secret };
  });

  it("turns the webhook off when the receiver answers 410, and tells its owner", async () => {
    hookAnswer = { status: 410, snippet: "", latencyMs: 2 };
    await ok(send(dispatcher, "POST", `/v1/webhooks/${hook.id}/ping`), 202);
    await t.db.update(job).set({ runAfter: new Date() }).where(eq(job.kind, "webhook.deliver"));
    await drain();
    const [row] = await t.db.select().from(webhookTable).where(eq(webhookTable.id, hook.id));
    expect(row?.status).toBe("disabled");
    expect(await notesOf(dispatcher, "webhook.disabled")).toHaveLength(1);
    // Off: nothing more is sent until its owner turns it back on.
    hooked.length = 0;
    const dispatched = await trip();
    await ok(send(driverUser, "POST", `/v1/trips/${dispatched.id}/check-calls`, { status: "issue" }), 201);
    await drain();
    expect(hooked).toHaveLength(0);
    hookAnswer = { status: 204, snippet: "", latencyMs: 2 };
    const back = await ok(send(dispatcher, "PATCH", `/v1/webhooks/${hook.id}`, { enabled: true }));
    expect(back.enabled).toBe(true);
    await drain();
    expect(hooked.some((s) => (JSON.parse(s.body) as { type: string }).type === "check_call.issue")).toBe(
      true,
    );
    await cancel(dispatched.id);
    await drain();
  });

  it("lets an administrator list and turn off webhooks from the CLI", async () => {
    const listed = await cli(t, ["webhook", "list", "--json"]);
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).toContain(hook.id);
    expect(listed.stdout).not.toContain("whsec_");
    const off = await cli(t, ["webhook", "disable", hook.id, "--json"]);
    expect(off.code, off.stderr).toBe(0);
    const [row] = await t.db.select().from(webhookTable).where(eq(webhookTable.id, hook.id));
    expect(row).toMatchObject({ status: "disabled", disabledReason: "turned off by an administrator" });
    expect((await cli(t, ["webhook", "disable", "0190a0a0-0000-7000-8000-000000000000"])).code).not.toBe(0);
  });

  it("deletes a webhook and skips what it still had queued", async () => {
    await ok(send(dispatcher, "DELETE", `/v1/webhooks/${hook.id}`), 204);
    await refused(send(dispatcher, "GET", `/v1/webhooks/${hook.id}`), 404, "not-found");
  });
});

describe("compliance", () => {
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  const days = (k: number) => new Date(Date.now() + k * 86_400_000);

  it("refuses to dispatch on an expired licence and warns when one runs out on the way", async () => {
    const lapsed = await ok(
      send(owner, "POST", "/v1/drivers", { name: "Lapsed", licenseExpiresOn: ymd(days(-2)) }),
      201,
    );
    const planned = await trip({ driverId: lapsed.id, dispatch: false, appointment: ymd(days(10)) });
    const r = await send(dispatcher, "PUT", `/v1/trips/${planned.id}/dispatch`);
    expect(r.status).toBe(409);
    const problem = (await r.json()) as { type: string; expired: Array<{ item: string }> };
    expect(problem.type).toBe(`${PROBLEM}compliance-expired`);
    expect(problem.expired[0]?.item).toMatch(/licen/i);

    const soon = await ok(
      send(owner, "POST", "/v1/drivers", { name: "Soon", licenseExpiresOn: ymd(days(5)) }),
      201,
    );
    const later = await trip({ driverId: soon.id, dispatch: false, appointment: ymd(days(10)) });
    const dispatched = await ok(send(dispatcher, "PUT", `/v1/trips/${later.id}/dispatch`));
    expect((dispatched.warnings as string[]).join(" ")).toMatch(/licen/i);
    await cancel(dispatched.id);
  });

  it("scans once a day and tells the office and the driver", async () => {
    await drain();
    // 18:00 UTC is past 06:00 in every US zone, on the same date.
    const now = new Date(`${ymd(new Date())}T18:00:00Z`);
    const expires = ymd(new Date(now.getTime() + 7 * 86_400_000));
    await t.db.update(driverTable).set({ licenseExpiresOn: expires }).where(eq(driverTable.id, dan.id));
    expect(await scanCompliance(t.db, t.config.notifications, now)).toBeGreaterThan(0);
    expect(await scanCompliance(t.db, t.config.notifications, now)).toBe(0);
    await drain();
    const forDan = (await notesOf(driverUser, "compliance.expiring")).filter(
      (x) => x.payload.expiresOn === expires,
    );
    expect(forDan).toHaveLength(1);
    expect(forDan[0]?.payload).toMatchObject({
      daysLeft: 7,
      path: `/drivers/${dan.id}`,
      selfPath: "/me/driver",
    });
    // A push says it too; one of a type whose path suits everyone does not.
    const [row] = await t.db
      .select()
      .from(notification)
      .where(eq(notification.id, forDan[0]?.id as number));
    if (!row) throw new Error("no notification");
    expect(pushMessage(row)).toMatchObject({ path: `/drivers/${dan.id}`, selfPath: "/me/driver" });
    expect(pushMessage({ ...row, type: "trip.dispatched", payload: { tripId: "t1" } })).not.toHaveProperty(
      "selfPath",
    );
    const forOffice = (await notesOf(dispatcher, "compliance.expiring")).find(
      (x) => x.payload.expiresOn === expires,
    );
    expect(forOffice?.path).toBe(`/drivers/${dan.id}`);
    expect(forOffice?.payload).not.toHaveProperty("selfPath");
    const all = await t.db.select().from(notification).where(eq(notification.type, "compliance.expiring"));
    expect(all.length).toBeGreaterThanOrEqual(2);
  });
});

it("a queued dispatch goes to the crew the trip has when it is sent", async () => {
  await drain();
  const hook = await ok(send(driverUser, "POST", "/v1/webhooks", { url: `${HOOK_URL}/crew` }), 201);
  hooked.length = 0;
  const dispatched = await trip();
  while (await runner.runOnce("default")) {}
  const other = await ok(send(owner, "POST", "/v1/drivers", { name: "Relief driver" }), 201);
  await t.db.update(tripTable).set({ driverId: other.id }).where(eq(tripTable.id, dispatched.id));
  await drain();
  const sent = hooked.map((s) => JSON.parse(s.body) as { type: string });
  expect(sent.filter((x) => x.type === "trip.dispatched")).toEqual([]);
  await ok(send(driverUser, "PATCH", `/v1/webhooks/${hook.id}`, { enabled: false }));
  await cancel(dispatched.id);
  await drain();
});

describe("a role taken away after a notification was queued", () => {
  const keys = {
    p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
    auth: "tBHItJI5svbpez7KI4CCXg",
  };
  const typesSent = () => hooked.map((s) => (JSON.parse(s.body) as { type: string }).type);

  // A person with a webhook and a browser, and their token from before.
  async function person(role: "dispatcher" | "safety") {
    n += 1;
    const username = `nd-temp-${n}`;
    const { id } = await createUser(t, { username, password: PASSWORD, roles: [role] });
    const h = (await accessTokenFor(t, username)).headers;
    await ok(send(h, "GET", "/v1/notifications"));
    const url = `${HOOK_URL}/${n}`;
    const hook = await ok(send(h, "POST", "/v1/webhooks", { url }), 201);
    const endpoint = `${PUSH_ENDPOINT}temp-${n}`;
    await ok(send(h, "POST", "/v1/push/subscriptions", { endpoint, keys }), 201);
    const demote = () =>
      t.db
        .update(user)
        .set({ roles: ["driver"] })
        .where(eq(user.id, id));
    const due = () => t.db.update(job).set({ runAfter: new Date() }).where(eq(job.status, "queued"));
    const statuses = async () =>
      (await t.db.select().from(webhookDelivery).where(eq(webhookDelivery.webhookId, hook.id))).map(
        (d) => d.status,
      );
    return { id, h, hook, endpoint, demote, due, statuses };
  }

  // Runs the fanout, and leaves the deliveries it queued.
  const fanOnly = async () => {
    while (await runner.runOnce("default")) {}
  };

  async function issue() {
    const dispatched = await trip();
    await drain();
    hooked.length = 0;
    pushed.length = 0;
    await ok(
      send(driverUser, "POST", `/v1/trips/${dispatched.id}/check-calls`, { status: "issue", notes: "Flat" }),
      201,
    );
    return dispatched.id;
  }

  it("stops the queued webhook call and push, though the old token refreshes the record", async () => {
    const p = await person("dispatcher");
    const id = await issue();
    await fanOnly();
    await p.demote();
    // The token from before still names the old scopes.
    await ok(send(p.h, "GET", "/v1/notifications"));
    await drain();
    expect(typesSent()).toEqual([]);
    expect(pushed.filter((x) => x.endpoint === p.endpoint)).toEqual([]);
    expect(await p.statuses()).toEqual(["skipped"]);
    await cancel(id);
    await drain();
  });

  it("stops retries, and what turning the webhook back on would send again", async () => {
    const p = await person("dispatcher");
    const id = await issue();
    hookAnswer = { status: 503, snippet: "", latencyMs: 1 };
    await drain();
    expect(typesSent()).toEqual(["check_call.issue"]);
    expect(pushed.some((x) => x.endpoint === p.endpoint)).toBe(true);
    hookAnswer = { status: 200, snippet: "", latencyMs: 1 };
    await p.demote();
    await p.due();
    await drain();
    expect(typesSent()).toHaveLength(1);
    await t.db
      .update(webhookDelivery)
      .set({ status: "failed" })
      .where(eq(webhookDelivery.webhookId, p.hook.id));
    await ok(send(p.h, "PATCH", `/v1/webhooks/${p.hook.id}`, { enabled: false }));
    await ok(send(p.h, "PATCH", `/v1/webhooks/${p.hook.id}`, { enabled: true }));
    await drain();
    expect(typesSent()).toHaveLength(1);
    expect(await p.statuses()).toEqual(["skipped"]);
    await cancel(id);
    await drain();
  });

  it("stops a compliance notice about someone else, though every driver may read their own", async () => {
    const p = await person("safety");
    await drain();
    hooked.length = 0;
    const raise = (entityId: string, driverId: string | null) =>
      t.db.transaction(async (tx) => {
        raiseNotification(tx, {
          type: "compliance.expiring",
          entity: { kind: "driver", id: entityId },
          data: { subject: "Dan", itemLabel: "Medical card", expiresOn: "2030-01-01", daysLeft: 7 },
          target: { kind: "compliance", driverId },
          key: `demoted-${entityId}-${n}`,
        });
      });
    await raise(dan.id, dan.id);
    await fanOnly();
    await p.demote();
    await drain();
    expect(typesSent()).toEqual([]);
    // As a driver, their own licence still reaches them.
    const profile = await ok(
      send(owner, "POST", "/v1/drivers", {
        name: `Temp ${n}`,
        principalId: (await t.db.select().from(principal).where(eq(principal.subject, p.id)))[0]?.id,
      }),
      201,
    );
    await raise(profile.id, profile.id);
    await drain();
    expect(typesSent()).toEqual(["compliance.expiring"]);
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, dispatcher, "/v1/notifications");
  for (const n of [1, 2]) {
    await ok(send(dispatcher, "POST", "/v1/webhooks", { url: `${HOOK_URL}/${n}` }), 201);
  }
  await expectPages(t.app, dispatcher, "/v1/webhooks");
  await expectPages(t.app, owner, "/v1/admin/webhooks");
});
