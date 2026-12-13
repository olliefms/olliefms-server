import http from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { jobHandlers } from "../../src/boot.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { user as userTable } from "../../src/db/schema/auth.js";
import {
  notification,
  notificationAudience,
  principal,
  webhookDelivery,
  webhook as webhookTable,
} from "../../src/db/schema/index.js";
import { job } from "../../src/db/schema/job.js";
import { createUserAccount } from "../../src/idp/users.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { raiseNotification } from "../../src/notifications/raise.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { accessTokenFor } from "../helpers/tokens.js";

// A role taken away must stop webhook delivery of alerts that role could see,
// including a delivery already queued, a retry of one that failed, a resend of
// what a disabled webhook missed, and an explicit retry. The audience row and
// the scopes stored on the webhook stay as they were at registration; those
// are not current access.

const MARKER = {
  queued: "bridge-note-queued-7c1e",
  retry: "yard-gate-retry-7c1e",
  resend: "2099-11-27",
  manual: "issue-note-manual-7c1e",
};

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Hit = { path: string; body: string };

let t: TestApp;
let runner: JobRunner;
let owner: H;
let port: number;
const hits: Hit[] = [];
let answer = 204;
let server: http.Server;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      hits.push({ path: req.url ?? "/", body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(answer, { "content-type": "text/plain" });
      res.end(answer >= 200 && answer < 300 ? "ok" : "no");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  t = await testApp({
    WEBHOOK_ALLOW_HTTP: "on",
    WEBHOOK_ALLOWED_CIDRS: "127.0.0.1/32",
  });
  const builtin = t.builtin;
  if (!builtin) throw new Error("built-in accounts are required");
  runner = createJobRunner({
    db: t.db,
    log: { log() {}, warn() {}, error() {} },
    // The same handlers boot registers, so delivery is authorized the way a
    // running server authorizes it.
    handlers: jobHandlers(t.db, t.config, "test", { builtin }),
  });
  const ownerUser = await t.db.transaction((tx) =>
    createUserAccount(tx, t.config, { username: "revoked-owner", roles: ["owner"] }),
  );
  if (!ownerUser) throw new Error("owner was not created");
  owner = (await accessTokenFor(t, "revoked-owner")).headers;
});

afterAll(async () => {
  await t?.stop();
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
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

async function drain(lane: "default" | "delivery") {
  for (let i = 0; i < 30; i++) {
    if (!(await runner.runOnce(lane))) return;
  }
  throw new Error(`${lane} jobs did not settle`);
}

const hookUrl = (name: string) => `http://127.0.0.1:${port}/hooks/${name}`;

async function user(username: string, roles: ["dispatcher"] | ["safety"] | ["driver"]) {
  const created = await t.db.transaction((tx) => createUserAccount(tx, t.config, { username, roles }));
  const headers = (await accessTokenFor(t, username)).headers;
  const [who] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, username));
  if (!who) throw new Error(`no principal ${username}`);
  return { id: created.id, principalId: who.id, headers };
}

async function register(h: H, name: string, types: string[]) {
  return ok(send(h, "POST", "/v1/webhooks", { url: hookUrl(name), types }), 201);
}

async function demote(userId: string) {
  await ok(send(owner, "PUT", `/v1/idp/users/${userId}/roles`, { roles: ["driver"] }));
}

async function raise(
  type: "check_call.delayed" | "check_call.issue" | "stop.running_late" | "compliance.expiring",
  data: Record<string, unknown>,
  key: string,
) {
  const target =
    type === "compliance.expiring"
      ? { kind: "compliance" as const, driverId: null }
      : {
          kind: "trip" as const,
          owners: { driverProfileIds: [] as string[], truckId: null },
          who: "office" as const,
        };
  await t.db.transaction(async (tx) => {
    raiseNotification(tx, {
      type,
      entity: { kind: type === "compliance.expiring" ? "driver" : "trip", id: key },
      data,
      target,
      key,
    });
  });
  await drain("default");
}

function posted(name: string, marker: string) {
  return hits.filter((h) => h.path.startsWith(`/hooks/${name}`) && h.body.includes(marker));
}

async function rowsFor(principalId: string, marker: string) {
  const rows = await t.db
    .select({
      id: webhookDelivery.id,
      status: webhookDelivery.status,
      payload: notification.payload,
      webhookId: webhookTable.id,
    })
    .from(webhookDelivery)
    .innerJoin(webhookTable, eq(webhookTable.id, webhookDelivery.webhookId))
    .innerJoin(notification, eq(notification.id, webhookDelivery.notificationId))
    .where(eq(webhookTable.principalId, principalId));
  return rows.filter((r) => JSON.stringify(r.payload).includes(marker));
}

// The exploit's inputs: the account no longer holds the scope, and neither the
// audience copy nor the webhook's stored scopes have been cut down.
async function stale(principalId: string, scope: string) {
  const [aud] = await t.db
    .select({ scopes: notificationAudience.scopes })
    .from(notificationAudience)
    .where(eq(notificationAudience.principalId, principalId));
  const [hook] = await t.db
    .select({ scopes: webhookTable.scopes })
    .from(webhookTable)
    .where(eq(webhookTable.principalId, principalId));
  const [person] = await t.db
    .select({ subject: principal.subject })
    .from(principal)
    .where(eq(principal.id, principalId));
  if (!person) throw new Error("principal missing");
  const [account] = await t.db
    .select({ roles: userTable.roles })
    .from(userTable)
    .where(eq(userTable.id, person.subject));
  expect(aud?.scopes).toContain(scope);
  expect(hook?.scopes).toContain(scope);
  expect(account?.roles).toEqual(["driver"]);
}

describe("webhook delivery after the role that could read the alert is removed", () => {
  it("does not post a queued check-call alert, and still posts it to someone who kept the role", async () => {
    const gone = await user("revoked-queue-a", ["dispatcher"]);
    const kept = await user("revoked-queue-b", ["dispatcher"]);
    await register(gone.headers, "queue-a", ["check_call.delayed"]);
    await register(kept.headers, "queue-b", ["check_call.delayed"]);
    const marker = MARKER.queued;
    await raise(
      "check_call.delayed",
      {
        tripId: "queue-trip",
        tripNumber: "Q-1",
        delayReason: "traffic",
        notes: marker,
        eta: null,
        location: null,
      },
      `queue:${marker}`,
    );
    await demote(gone.id);
    // A later alert is raised after the role is gone. Fan-out must already
    // leave the demoted account out; this one must not be posted either.
    const later = `${marker}-later`;
    await raise(
      "check_call.delayed",
      {
        tripId: "queue-trip-2",
        tripNumber: "Q-2",
        delayReason: "weather",
        notes: later,
        eta: null,
        location: null,
      },
      `queue:${later}`,
    );
    await stale(gone.principalId, SCOPE.tripsRead);
    await drain("delivery");

    expect(posted("queue-b", marker).length).toBeGreaterThan(0);
    expect(posted("queue-a", marker)).toEqual([]);
    expect(posted("queue-a", later)).toEqual([]);
    const sentToGone = await rowsFor(gone.principalId, marker);
    expect(sentToGone).toHaveLength(1);
    expect(sentToGone[0]?.status).not.toBe("pending");
    expect(sentToGone[0]?.status).not.toBe("succeeded");
    const sentToKept = await rowsFor(kept.principalId, marker);
    expect(sentToKept[0]?.status).toBe("succeeded");
  });

  it("does not post a retry of a failed running-late alert after trips:read is removed", async () => {
    const who = await user("revoked-retry", ["dispatcher"]);
    await register(who.headers, "retry", ["stop.running_late"]);
    const marker = MARKER.retry;
    await raise(
      "stop.running_late",
      {
        tripId: "retry-trip",
        tripNumber: "R-1",
        stopId: "retry-stop",
        stopName: marker,
        lateMinutes: 50,
      },
      `retry:${marker}`,
    );
    answer = 503;
    await drain("delivery");
    expect(posted("retry", marker)).toHaveLength(1);
    answer = 204;
    await demote(who.id);
    await stale(who.principalId, SCOPE.tripsRead);
    // The failed attempt is due again on the delivery schedule.
    await t.db.update(job).set({ runAfter: new Date() }).where(eq(job.kind, "webhook.deliver"));
    const before = posted("retry", marker).length;
    await drain("delivery");
    expect(posted("retry", marker)).toHaveLength(before);
    const rows = await rowsFor(who.principalId, marker);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).not.toBe("pending");
    expect(rows[0]?.status).not.toBe("succeeded");
  });

  it("does not resend a missed compliance alert when the webhook is turned back on", async () => {
    const who = await user("revoked-resend", ["safety"]);
    const hook = await register(who.headers, "resend", ["compliance.expiring"]);
    await ok(send(who.headers, "PATCH", `/v1/webhooks/${hook.id}`, { enabled: false }));
    const marker = MARKER.resend;
    await raise(
      "compliance.expiring",
      {
        daysLeft: 7,
        itemLabel: "Driver's licence",
        subject: "Pat Example",
        expiresOn: marker,
        path: "/drivers/pat",
      },
      `resend:${marker}`,
    );
    expect(posted("resend", marker)).toEqual([]);
    await demote(who.id);
    // The token from before the change still calls the API. The driver role
    // keeps webhooks:write, so turning the receiver back on is still allowed.
    await ok(send(who.headers, "PATCH", `/v1/webhooks/${hook.id}`, { enabled: true }));
    await stale(who.principalId, SCOPE.complianceRead);
    await drain("delivery");
    expect(posted("resend", marker)).toEqual([]);
    const rows = await rowsFor(who.principalId, marker);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).not.toBe("pending");
    expect(rows[0]?.status).not.toBe("succeeded");
  });

  it("does not post an alert that its owner retries after the scope is removed", async () => {
    const who = await user("revoked-manual", ["dispatcher"]);
    const hook = await register(who.headers, "manual", ["check_call.issue"]);
    const marker = MARKER.manual;
    await raise(
      "check_call.issue",
      {
        tripId: "manual-trip",
        tripNumber: "M-1",
        delayReason: null,
        notes: marker,
        eta: null,
        location: null,
      },
      `manual:${marker}`,
    );
    answer = 503;
    await drain("delivery");
    expect(posted("manual", marker)).toHaveLength(1);
    answer = 204;
    await demote(who.id);
    const [row] = await rowsFor(who.principalId, marker);
    if (!row) throw new Error("delivery missing");
    await ok(send(who.headers, "POST", `/v1/webhooks/${hook.id}/deliveries/${row.id}/retry`), 202);
    await stale(who.principalId, SCOPE.tripsRead);
    const before = posted("manual", marker).length;
    await drain("delivery");
    expect(posted("manual", marker)).toHaveLength(before);
    const rows = await rowsFor(who.principalId, marker);
    expect(rows[0]?.status).not.toBe("pending");
    expect(rows[0]?.status).not.toBe("succeeded");
  });
});
