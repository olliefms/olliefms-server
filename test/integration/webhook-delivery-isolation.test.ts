import http from "node:http";
import type { AddressInfo } from "node:net";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { job, notification, principal } from "../../src/db/schema/index.js";
import { enqueue } from "../../src/jobs/queue.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { PUSH_JOB, PUSH_MAX_ATTEMPTS, WEBHOOK_JOB } from "../../src/notifications/fanout.js";
import type { PushSender } from "../../src/push/deliver.js";
import { pushHandler } from "../../src/push/deliver.js";
import { webhookHandler } from "../../src/webhooks/deliver.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// One account that may register webhooks (a driver) must not be able to keep
// the shared delivery lane, which also sends everyone else's push, busy with
// test pings. A receiver's Retry-After must not postpone that work for months.

const PASSWORD = "placeholder-not-a-secret";
const YEAR_SECONDS = 365 * 24 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const PUSH_ENDPOINT = "https://fcm.googleapis.com/fcm/send/office-alerts";

type H = Record<string, string>;

let t: TestApp;
let runner: JobRunner;
let port = 0;
let openSockets = 0;
const pushCalls: string[] = [];
const quiet = { log() {}, warn() {}, error() {} };

const server = http.createServer((req, res) => {
  req.on("error", () => {});
  req.resume();
  const path = req.url ?? "";
  if (path.startsWith("/hang")) return;
  if (path.startsWith("/year")) {
    res.writeHead(503, { "retry-after": String(YEAR_SECONDS), "content-type": "text/plain" });
    res.end("later");
    return;
  }
  if (path.startsWith("/dated")) {
    const when = new Date(Date.now() + YEAR_SECONDS * 1000).toUTCString();
    res.writeHead(503, { "retry-after": when, "content-type": "text/plain" });
    res.end("later");
    return;
  }
  res.writeHead(404);
  res.end();
});
server.on("connection", (socket) => {
  openSockets++;
  socket.on("close", () => {
    openSockets--;
  });
});

const fakePush: PushSender = async (sub) => {
  pushCalls.push(sub.endpoint);
  return { statusCode: 201 };
};

function send(h: H, method: string, path: string, body?: unknown, extra: H = {}) {
  return t.app.request(path, {
    method,
    headers: { ...h, ...extra, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function jsonOf(res: Response, status: number): Promise<Record<string, unknown>> {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

const waitFor = async (pred: () => boolean, ms: number) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return pred();
};

async function principalId(username: string) {
  const [row] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, username));
  if (!row) throw new Error(`no principal ${username}`);
  return row.id;
}

async function queuedWebhookJobs() {
  return t.db
    .select()
    .from(job)
    .where(and(eq(job.kind, WEBHOOK_JOB), eq(job.status, "queued")));
}

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      port = (server.address() as AddressInfo).port;
      resolve();
    });
  });
  t = await testApp({
    VAPID_SUBJECT: "mailto:ops@example.com",
    WEBHOOK_ALLOW_HTTP: "on",
    WEBHOOK_ALLOWED_CIDRS: "127.0.0.1/32",
  });
  runner = createJobRunner({
    db: t.db,
    log: quiet,
    lanes: { delivery: t.config.jobDeliveryConcurrency },
    handlers: [
      pushHandler(t.db, t.config.notifications, fakePush),
      webhookHandler(t.db, { config: t.config.notifications }),
    ],
  });
  await createUser(t, { username: "flood-driver", password: PASSWORD, roles: ["driver"] });
  await createUser(t, { username: "flood-office", password: PASSWORD, roles: ["dispatcher"] });
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await runner?.stop();
  await t?.stop();
});

describe("a receiver cannot postpone webhook delivery for a year", () => {
  async function pingAndRun(path: string) {
    await t.db.delete(job);
    const driver = (await accessTokenFor(t, "flood-driver")).headers;
    const hook = await jsonOf(
      await send(driver, "POST", "/v1/webhooks", { url: `http://127.0.0.1:${port}${path}` }),
      201,
    );
    await jsonOf(await send(driver, "POST", `/v1/webhooks/${hook.id}/ping`), 202);
    expect(await runner.runOnce("delivery")).toBe(true);
    const queued = await queuedWebhookJobs();
    const horizon = Date.now() + DAY_MS;
    for (const row of queued) expect(row.runAfter.getTime()).toBeLessThan(horizon);
  }

  it("ignores a Retry-After delay of a year", async () => {
    await pingAndRun("/year");
  });

  it("ignores a Retry-After date a year ahead", async () => {
    await pingAndRun("/dated");
  });
});

describe("test pings cannot take the shared delivery lane", () => {
  it("lets another account's push run while a driver's slow test pings are still open", async () => {
    await t.db.delete(job);
    pushCalls.length = 0;
    const slots = t.config.jobDeliveryConcurrency;
    const driver = (await accessTokenFor(t, "flood-driver")).headers;
    const office = (await accessTokenFor(t, "flood-office")).headers;
    const officeId = await principalId("flood-office");
    const sub = await jsonOf(
      await send(office, "POST", "/v1/push/subscriptions", {
        endpoint: PUSH_ENDPOINT,
        keys: { p256dh: "placeholder-p256dh", auth: "placeholder-auth" },
      }),
      201,
    );
    const [note] = await t.db
      .insert(notification)
      .values({
        recipientPrincipalId: officeId,
        type: "trip.dispatched",
        payload: { tripNumber: "1001" },
        dedupeKey: "office-push-during-webhook-flood",
      })
      .returning({ id: notification.id });
    if (!note) throw new Error("notification insert returned no row");
    await enqueue(t.db, {
      kind: PUSH_JOB,
      payload: { notificationId: note.id, subscriptionId: sub.id },
      maxAttempts: PUSH_MAX_ATTEMPTS,
    });
    expect(await runner.runOnce("delivery")).toBe(true);
    expect(pushCalls).toContain(PUSH_ENDPOINT);
    pushCalls.length = 0;

    const hookIds: string[] = [];
    for (const name of ["a", "b"]) {
      const hook = await jsonOf(
        await send(driver, "POST", "/v1/webhooks", { url: `http://127.0.0.1:${port}/hang/${name}` }),
        201,
      );
      hookIds.push(String(hook.id));
    }

    let accepted = 0;
    for (const id of hookIds) {
      for (let n = 0; n < slots; n++) {
        const extra = n % 2 === 0 ? { "idempotency-key": `flood-${id}-${n}` } : {};
        const res = await send(driver, "POST", `/v1/webhooks/${id}/ping`, undefined, extra);
        if (res.status === 202) accepted++;
        else await res.text();
      }
    }
    expect(accepted).toBeGreaterThan(0);

    const queuedBefore = (await queuedWebhookJobs()).length;
    const occupy = Math.min(slots, queuedBefore);
    runner.start();
    try {
      await waitFor(() => openSockets >= occupy || occupy === 0, 8_000);
      await enqueue(t.db, {
        kind: PUSH_JOB,
        payload: { notificationId: note.id, subscriptionId: sub.id },
        maxAttempts: PUSH_MAX_ATTEMPTS,
      });
      runner.wake();
      const delivered = await waitFor(() => pushCalls.length > 0, 4_000);
      expect(
        delivered,
        `${accepted} test pings accepted, ${queuedBefore} delivery jobs queued, ${openSockets} receiver sockets still open`,
      ).toBe(true);
    } finally {
      server.closeAllConnections();
      await runner.stop();
    }
  });
});
