import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { emailMessage, trackingUpdate, trackingWebhook } from "../../src/db/schema/index.js";
import type { JobRow } from "../../src/jobs/queue.js";
import { RetryableJobError } from "../../src/jobs/runner.js";
import { trackingVerifyHandler, verifySignupWebhook } from "../../src/tracking/signup.js";
import { tickTenant } from "../../src/tracking/updates.js";
import type { WebhookResponse, WebhookSender } from "../../src/webhooks/send.js";
import { verify } from "../../src/webhooks/sign.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Signing up for a load's updates on its tracking page (R26 PR 3): email
// sign-ups confirmed by their owner, webhooks that pass a signed check, limits,
// and revoking the shared link ending them.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
const HOOK_URL = "https://93.184.215.14/hooks/tracking";
const ORIGIN = "http://localhost:3000";
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Sent = { headers: Record<string, string>; body: string };

let t: TestApp;
let owner: H;
let dispatcher: H;
let customerId: string;
let pickupFacility: string;
let deliveryFacility: string;
let n = 0;

const sent: Sent[] = [];
let answer: (body: string) => WebhookResponse = (body) => ({
  status: 200,
  snippet: JSON.stringify({ challenge: (JSON.parse(body) as { challenge: string }).challenge }),
  latencyMs: 2,
});
const fakeSend: WebhookSender = async (_target, headers, body) => {
  sent.push({ headers, body });
  return answer(body);
};
const verifyDeps = () => ({ config: t.config, send: fakeSend });

beforeAll(async () => {
  t = await testApp({ EMAIL_PROVIDER: "log", EMAIL_FROM: "dispatch@olliefms.example" });
  await createUser(t, { username: "su-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "su-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "su-owner")).headers;
  dispatcher = (await accessTokenFor(t, "su-dispatcher")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Broker Co" }), 201)).id;
  const place = async (name: string, city: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city, state: "TN" },
          lat: 35.1,
          lng: -90,
          timezone: "America/Chicago",
        }),
        201,
      )
    ).id;
  pickupFacility = await place("Memphis DC", "Memphis");
  deliveryFacility = await place("Nashville DC", "Nashville");
  await tickTenant(t.db, { config: t.config });
});
afterAll(async () => {
  await t?.stop();
});
beforeEach(() => {
  sent.length = 0;
  answer = (body) => ({
    status: 200,
    snippet: JSON.stringify({ challenge: (JSON.parse(body) as { challenge: string }).challenge }),
    latencyMs: 2,
  });
});

function send(h: H, method: string, path: string, body?: unknown) {
  return t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const form = (path: string, fields: Record<string, string>, origin: string | null = ORIGIN) =>
  t.app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(origin ? { origin } : {}),
    },
    body: new URLSearchParams(fields).toString(),
  });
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

// A load with tracking on and one shared link (the invite).
async function invited() {
  n += 1;
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      loadNumber: `SU-${n}`,
      customerRef: `PO-${n}`,
      stops: [
        { type: "pickup", facilityId: pickupFacility, appointmentStart: "2026-12-01T08:00" },
        { type: "delivery", facilityId: deliveryFacility, appointmentStart: "2026-12-01T09:00" },
      ],
    }),
    201,
  );
  await ok(send(dispatcher, "PATCH", `/v1/loads/${load.id}/tracking`, { enabled: true }));
  const link = await ok(
    send(dispatcher, "POST", `/v1/loads/${load.id}/tracking/links`, { kind: "link", label: "Invite" }),
    201,
  );
  const token = new URL(link.url as string).pathname.split("/").at(-1) as string;
  return { load, link, token };
}
const trackingOf = async (loadId: string) => ok(send(owner, "GET", `/v1/loads/${loadId}/tracking`));
const confirmations = (loadId: string) =>
  t.db
    .select()
    .from(emailMessage)
    .where(and(eq(emailMessage.relatedId, loadId), eq(emailMessage.purpose, "tracking.confirm")));

describe("email sign-up", () => {
  it("offers sign-up from the page and starts updates only once confirmed", async () => {
    const { load, link, token } = await invited();
    const pageHtml = await (await t.app.request(`/track/${token}`)).text();
    expect(pageHtml).toContain(`/track/${token}/updates`);
    const updates = await t.app.request(`/track/${token}/updates`);
    expect(updates.status).toBe(200);
    const updatesHtml = await updates.text();
    expect(updatesHtml).toContain(`action="/track/${token}/updates/email"`);
    expect(updatesHtml).toContain(`action="/track/${token}/updates/webhook"`);
    expect(updatesHtml).not.toContain('http-equiv="refresh"');

    const done = await form(`/track/${token}/updates/email`, { email: "Desk@Broker.example" });
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("Check your email");
    const [mail] = await confirmations(load.id);
    expect(mail?.toAddress).toBe("desk@broker.example");
    expect(mail?.subject).toBe(
      `Confirm updates about load ${load.loadNumber} from ${mail?.subject.split(" from ")[1]}`,
    );
    const confirmUrl =
      /http:\/\/localhost:3000(\/track\/olltr_[A-Za-z0-9_-]{43}\/confirm\/[A-Za-z0-9_-]{43})/.exec(
        mail?.bodyText ?? "",
      )?.[1] as string;
    expect(confirmUrl).toBeTruthy();

    const signedUp = ((await trackingOf(load.id)).links as Rec[]).find((l) => l.signedUpFrom === link.id);
    expect(signedUp).toMatchObject({ kind: "email", email: "desk@broker.example", confirmed: false });
    await refused(
      send(dispatcher, "POST", `/v1/loads/${load.id}/tracking/links/${signedUp?.id}/send`),
      409,
      "link-unconfirmed",
    );
    // Asked again at once: no second message, and the same answer.
    expect((await form(`/track/${token}/updates/email`, { email: "desk@broker.example" })).status).toBe(200);
    await ok(send({}, "POST", `/v1/tracking/${token}/subscriptions`, { email: "desk@broker.example" }), 202);
    expect(await confirmations(load.id)).toHaveLength(1);

    // Opening the link confirms nothing; the button does.
    const open = await t.app.request(confirmUrl);
    expect(open.status).toBe(200);
    expect(await open.text()).toContain('method="post"');
    expect(((await trackingOf(load.id)).links as Rec[]).find((l) => l.id === signedUp?.id)?.confirmed).toBe(
      false,
    );
    expect((await t.app.request(`${confirmUrl.slice(0, -3)}AAA`, { method: "POST" })).status).toBe(404);
    expect(
      (await t.app.request(confirmUrl, { method: "POST", headers: { origin: "https://evil.example" } }))
        .status,
    ).toBe(403);
    const yes = await t.app.request(confirmUrl, { method: "POST", headers: { origin: ORIGIN } });
    expect(yes.status).toBe(200);
    expect(await yes.text()).toContain("Confirmed");
    expect(((await trackingOf(load.id)).links as Rec[]).find((l) => l.id === signedUp?.id)?.confirmed).toBe(
      true,
    );
    // Used once.
    expect((await t.app.request(confirmUrl, { method: "POST" })).status).toBe(404);

    // Updates go to the confirmed address, never to one still waiting.
    await ok(send({}, "POST", `/v1/tracking/${token}/subscriptions`, { email: "later@broker.example" }), 202);
    await t.db.insert(trackingUpdate).values({
      loadId: load.id,
      type: "delivered",
      occurredAt: new Date(),
      detail: { status: "delivered" },
    });
    await tickTenant(t.db, { config: t.config });
    const updateMail = await t.db
      .select()
      .from(emailMessage)
      .where(and(eq(emailMessage.relatedId, load.id), eq(emailMessage.purpose, "tracking.update")));
    expect(updateMail.map((m) => m.toAddress)).toEqual(["desk@broker.example"]);
  });

  it("refuses a bad address, a foreign page, a paused or gone link, and too many addresses", async () => {
    const { load, link, token } = await invited();
    await refused(
      send({}, "POST", `/v1/tracking/${token}/subscriptions`, { email: "nope" }),
      400,
      "validation",
    );
    const bad = await form(`/track/${token}/updates/email`, { email: "nope" });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("must be an email address");
    await refused(
      t.app.request(`/v1/tracking/${token}/subscriptions`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: JSON.stringify({ email: "a@b.example" }),
      }),
      403,
      "forbidden",
    );
    for (let i = 0; i < 10; i++)
      await ok(send({}, "POST", `/v1/tracking/${token}/subscriptions`, { email: `p${i}@b.example` }), 202);
    await refused(
      send({}, "POST", `/v1/tracking/${token}/subscriptions`, { email: "p10@b.example" }),
      409,
      "too-many-signups",
    );
    await ok(send(dispatcher, "PATCH", `/v1/loads/${load.id}/tracking`, { enabled: false }));
    await refused(
      send({}, "POST", `/v1/tracking/${token}/subscriptions`, { email: "x@b.example" }),
      409,
      "link-paused",
    );
    await ok(send(dispatcher, "PATCH", `/v1/loads/${load.id}/tracking`, { enabled: true }));
    await ok(send(dispatcher, "DELETE", `/v1/loads/${load.id}/tracking/links/${link.id}`));
    await refused(
      send({}, "POST", `/v1/tracking/${token}/subscriptions`, { email: "x@b.example" }),
      410,
      "link-gone",
    );
    // Revoking the invite revoked every sign-up made from it.
    const links = (await trackingOf(load.id)).links as Rec[];
    expect(links.filter((l) => l.signedUpFrom === link.id).every((l) => l.state === "revoked")).toBe(true);
  });
});

describe("webhook sign-up", () => {
  it("saves a pending webhook, shows its secret once, and starts it when the check passes", async () => {
    const { load, link, token } = await invited();
    await refused(
      send({}, "POST", `/v1/tracking/${token}/webhooks`, { url: "https://10.0.0.1/x" }),
      400,
      "validation",
    );
    await refused(
      send({ "Idempotency-Key": "k1" }, "POST", `/v1/tracking/${token}/webhooks`, { url: HOOK_URL }),
      400,
      "validation",
    );
    const hook = await ok(send({}, "POST", `/v1/tracking/${token}/webhooks`, { url: HOOK_URL }), 201);
    expect(hook).toMatchObject({ url: HOOK_URL, status: "pending", positionMinutes: null, types: null });
    expect(hook.secret).toMatch(/^whsec_/);
    const listed = await trackingOf(load.id);
    expect(listed.webhooks).toEqual([
      expect.objectContaining({ id: hook.id, status: "pending", signedUpFrom: link.id }),
    ]);
    expect(JSON.stringify(listed)).not.toContain(hook.secret as string);

    // Pending: no updates.
    expect(await verifySignupWebhook(t.db, verifyDeps(), hook.id)).toBe("verified");
    const check = sent[0] as Sent;
    const body = JSON.parse(check.body) as { type: string; challenge: string };
    expect(body.type).toBe("tracking.verify");
    const ts = Number(check.headers["webhook-timestamp"]);
    expect(
      verify(
        hook.secret as string,
        check.headers["webhook-id"] as string,
        ts,
        check.body,
        check.headers["webhook-signature"] as string,
      ),
    ).toBe(true);
    const [row] = await t.db.select().from(trackingWebhook).where(eq(trackingWebhook.id, hook.id));
    expect(row).toMatchObject({ status: "active", loadId: load.id, customerId: null });
    expect(row?.verifiedAt).not.toBeNull();
    // A second run does nothing.
    expect(await verifySignupWebhook(t.db, verifyDeps(), hook.id)).toBe("done");

    // At most two per link.
    await ok(send({}, "POST", `/v1/tracking/${token}/webhooks`, { url: `${HOOK_URL}/2` }), 201);
    await refused(
      send({}, "POST", `/v1/tracking/${token}/webhooks`, { url: `${HOOK_URL}/3` }),
      409,
      "too-many-webhooks",
    );

    // The office can remove one; revoking the invite removes the rest.
    await ok(send(dispatcher, "DELETE", `/v1/loads/${load.id}/tracking/webhooks/${hook.id}`), 204);
    expect(((await trackingOf(load.id)).webhooks as Rec[]).map((h) => h.id)).not.toContain(hook.id);
    await ok(send(dispatcher, "DELETE", `/v1/loads/${load.id}/tracking/links/${link.id}`));
    expect((await trackingOf(load.id)).webhooks).toEqual([]);
  });

  it("retries a failing check and drops the webhook when it never passes", async () => {
    const { load, token } = await invited();
    const hook = await ok(send({}, "POST", `/v1/tracking/${token}/webhooks`, { url: HOOK_URL }), 201);
    answer = () => ({ status: 200, snippet: "ok", latencyMs: 2 });
    await expect(verifySignupWebhook(t.db, verifyDeps(), hook.id)).rejects.toBeInstanceOf(RetryableJobError);
    expect(((await trackingOf(load.id)).webhooks as Rec[])[0]).toMatchObject({
      status: "pending",
      disabledReason: "its answer did not contain the challenge",
    });
    answer = () => ({ status: 500, snippet: "", latencyMs: 2 });
    await expect(verifySignupWebhook(t.db, verifyDeps(), hook.id)).rejects.toBeInstanceOf(RetryableJobError);
    await trackingVerifyHandler(t.db, verifyDeps()).giveUp?.({ webhookId: hook.id }, "x", {} as JobRow);
    expect((await trackingOf(load.id)).webhooks).toEqual([]);
    // It no longer counts against the link.
    await ok(send({}, "POST", `/v1/tracking/${token}/webhooks`, { url: HOOK_URL }), 201);
    await ok(send({}, "POST", `/v1/tracking/${token}/webhooks`, { url: HOOK_URL }), 201);
  });

  it("shows the secret on the page form", async () => {
    const { token } = await invited();
    const res = await form(`/track/${token}/updates/webhook`, { url: HOOK_URL });
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/<code>whsec_[^<]+<\/code>/);
    const bad = await form(`/track/${token}/updates/webhook`, { url: "http://93.184.215.14/x" });
    expect(bad.status).toBe(400);
    expect(
      (await form(`/track/${token}/updates/webhook`, { url: HOOK_URL }, "https://evil.example")).status,
    ).toBe(403);
  });
});
