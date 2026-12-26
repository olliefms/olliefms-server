import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { adminAudit, emailMessage, emailSuppression, tenantSetting } from "../../src/db/schema/index.js";
import { emailHandler } from "../../src/email/send.js";
import { EMAIL_SMTP_KEY } from "../../src/email/settings.js";
import { queueEmail } from "../../src/email/store.js";
import { EmailSendError, type EmailTransport, type OutboundMessage } from "../../src/email/transport.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Outbound email and the tenant brand (R26, decisions B1-B3, B18, B19): the
// queue and the email.send job through fake transports, a tenant's own SMTP
// server over the server's default, suppression, and the admin routes.

const PASSWORD = "correct horse battery";
const KEY = Buffer.alloc(32, 7).toString("base64");
type H = Record<string, string>;

let t: TestApp;
let runner: JobRunner;
let owner: H;
let dispatcher: H;
const sent: Array<{ via: string; m: OutboundMessage; pinned?: string }> = [];
let answer: Error | null = null;
let tenantSettings: unknown = null;

const fake = (via: string, pinned?: string): EmailTransport => ({
  kind: "smtp",
  async send(m) {
    sent.push({ via, m, ...(pinned ? { pinned } : {}) });
    if (answer) throw answer;
    return { response: "250 ok" };
  },
});

// A 1x1 PNG.
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
    "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
  "hex",
);

beforeAll(async () => {
  t = await testApp({
    EMAIL_PROVIDER: "log",
    EMAIL_FROM: "dispatch@olliefms.example",
    MODULES_SECRET_KEY: KEY,
  });
  runner = createJobRunner({
    db: t.db,
    log: { log() {}, warn() {}, error() {} },
    handlers: [
      emailHandler(t.db, {
        config: t.config,
        serverTransport: async () => fake("server"),
        tenantTransport: (s, pinned) => {
          tenantSettings = s;
          return fake("tenant", pinned);
        },
        resolveHost: async (host) => host,
      }),
    ],
  });
  await createUser(t, { username: "em-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "em-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "em-owner")).headers;
  dispatcher = (await accessTokenFor(t, "em-dispatcher")).headers;
});

afterAll(async () => {
  await t?.stop();
});

beforeEach(() => {
  sent.length = 0;
  answer = null;
  tenantSettings = null;
});

function send(h: H, method: string, path: string, body?: unknown, contentType = "application/json") {
  return t.app.request(path, {
    method,
    headers: { ...h, ...(body !== undefined ? { "content-type": contentType } : {}) },
    ...(body !== undefined
      ? { body: (body instanceof Uint8Array ? body : JSON.stringify(body)) as BodyInit }
      : {}),
  });
}

async function ok(res: Response | Promise<Response>, status = 200) {
  const r = await res;
  const text = await r.text();
  expect(r.status, text).toBe(status);
  return text ? JSON.parse(text) : null;
}

const drain = async () => {
  while (await runner.runOnce("delivery")) {}
};

describe("the queue and the send job", () => {
  it("sends through the server's default, then drops the body", async () => {
    const m = await ok(send(owner, "POST", "/v1/system/email/test", { to: "Broker@Example.com" }), 202);
    expect(m).toMatchObject({ to: "broker@example.com", status: "queued", purpose: "test" });
    expect(m.messageId).toMatch(/^<[0-9a-f-]+@olliefms\.example>$/);
    await drain();
    expect(sent).toHaveLength(1);
    const out = sent[0]?.m as OutboundMessage;
    expect(out.from).toEqual({ name: "Default", address: "dispatch@olliefms.example" });
    expect(out.headers["X-OllieFMS-Purpose"]).toBe("test");
    expect(out.html).toContain("Test message");
    const [row] = await t.db.select().from(emailMessage).where(eq(emailMessage.id, m.id));
    expect(row).toMatchObject({ status: "sent", transport: "server", bodyText: null, bodyHtml: null });
  });

  it("retries a temporary failure and suppresses an address refused for good", async () => {
    answer = new EmailSendError("SMTP 451: try later", false);
    const m = await ok(send(owner, "POST", "/v1/system/email/test", { to: "flaky@example.com" }), 202);
    await drain();
    let [row] = await t.db.select().from(emailMessage).where(eq(emailMessage.id, m.id));
    expect(row).toMatchObject({ status: "queued", attempts: 1, lastError: "SMTP 451: try later" });
    expect(row?.bodyText).not.toBeNull();

    answer = new EmailSendError("SMTP 550: no such user", true);
    const r = await ok(send(owner, "POST", "/v1/system/email/test", { to: "gone@example.com" }), 202);
    await drain();
    [row] = await t.db.select().from(emailMessage).where(eq(emailMessage.id, r.id));
    expect(row).toMatchObject({ status: "failed", bodyText: null });
    const list = await ok(send(owner, "GET", "/v1/system/email/suppressions"));
    expect(list.items).toEqual([
      expect.objectContaining({ address: "gone@example.com", reason: "rejected" }),
    ]);

    // The next message to it is recorded as suppressed and never sent.
    answer = null;
    const again = await ok(send(owner, "POST", "/v1/system/email/test", { to: "gone@example.com" }), 202);
    expect(again.status).toBe("suppressed");
    await drain();
    expect(sent.filter((s) => s.m.to === "gone@example.com")).toHaveLength(1);

    // The office takes it off the list.
    await ok(send(owner, "DELETE", "/v1/system/email/suppressions/gone@example.com"), 204);
    await ok(send(owner, "DELETE", "/v1/system/email/suppressions/gone@example.com"), 404);
  });

  it("shows the log newest first, without bodies", async () => {
    const log = await ok(send(owner, "GET", "/v1/system/email/messages?limit=2"));
    expect(log.items).toHaveLength(2);
    expect(log.nextCursor).not.toBeNull();
    expect(JSON.stringify(log)).not.toMatch(/bodyText|bodyHtml/);
  });

  it("queues as the caller's transaction does, in the caller's tenant", async () => {
    await t.db.transaction((tx) =>
      queueEmail(tx, { to: "a@example.com", purpose: "test", subject: "x", text: "y" }, "example.com"),
    );
    await drain();
    expect(sent.map((s) => s.m.to)).toContain("a@example.com");
  });
});

describe("a tenant's own SMTP server", () => {
  it("is stored with its password sealed, never shown, and used over the default", async () => {
    const own = await ok(
      send(owner, "PUT", "/v1/system/email/smtp", {
        host: "93.184.215.14",
        port: 587,
        tls: "starttls",
        user: "dispatch@carrier.example",
        password: "s3cret-pass",
        fromAddress: "Dispatch@Carrier.example",
      }),
    );
    expect(own).toMatchObject({
      host: "93.184.215.14",
      hasPassword: true,
      fromAddress: "dispatch@carrier.example",
    });
    expect(JSON.stringify(own)).not.toContain("s3cret");
    const [stored] = await t.db.select().from(tenantSetting).where(eq(tenantSetting.key, EMAIL_SMTP_KEY));
    expect(JSON.stringify(stored?.value)).not.toContain("s3cret");
    const audits = await t.db.select().from(adminAudit).where(eq(adminAudit.command, "email smtp set"));
    expect(JSON.stringify(audits)).not.toContain("s3cret");

    const settings = await ok(send(owner, "GET", "/v1/system/email"));
    expect(settings).toMatchObject({
      available: true,
      own: { hasPassword: true },
      sendsAs: { address: "dispatch@carrier.example" },
    });

    await ok(send(owner, "POST", "/v1/system/email/test", { to: "x@example.com" }), 202);
    await drain();
    expect(sent[0]).toMatchObject({ via: "tenant", pinned: "93.184.215.14" });
    expect(sent[0]?.m.from.address).toBe("dispatch@carrier.example");
    expect(tenantSettings).toMatchObject({ host: "93.184.215.14", password: "s3cret-pass" });

    // A PUT without the password keeps it.
    await ok(
      send(owner, "PUT", "/v1/system/email/smtp", {
        host: "93.184.215.14",
        port: 465,
        tls: "implicit",
        user: "dispatch@carrier.example",
        fromAddress: "dispatch@carrier.example",
      }),
    );
    expect((await ok(send(owner, "GET", "/v1/system/email"))).own).toMatchObject({
      port: 465,
      hasPassword: true,
    });

    // Never for another host or user: it is asked for again, and nothing changes.
    const kept = {
      host: "93.184.215.14",
      port: 465,
      tls: "implicit",
      user: "dispatch@carrier.example",
      fromAddress: "dispatch@carrier.example",
    };
    for (const other of [{ host: "93.184.215.15" }, { user: "someone@carrier.example" }, { user: null }]) {
      const refused = await send(owner, "PUT", "/v1/system/email/smtp", { ...kept, ...other });
      expect(refused.status).toBe(409);
      expect((await refused.json()).type).toMatch(/smtp-password-required$/);
    }
    expect((await ok(send(owner, "GET", "/v1/system/email"))).own).toMatchObject({
      ...kept,
      hasPassword: true,
    });
    const moved = { ...kept, host: "93.184.215.15" };
    expect(
      await ok(send(owner, "PUT", "/v1/system/email/smtp", { ...moved, password: "new-one" })),
    ).toMatchObject({ host: "93.184.215.15", hasPassword: true });
    expect(await ok(send(owner, "PUT", "/v1/system/email/smtp", { ...kept, password: null }))).toMatchObject({
      host: "93.184.215.14",
      hasPassword: false,
    });
    // With none stored there is none to protect.
    expect(await ok(send(owner, "PUT", "/v1/system/email/smtp", moved))).toMatchObject({
      hasPassword: false,
    });

    await ok(send(owner, "DELETE", "/v1/system/email/smtp"), 204);
    await ok(send(owner, "POST", "/v1/system/email/test", { to: "y@example.com" }), 202);
    await drain();
    expect(sent.at(-1)?.via).toBe("server");
  });

  it("refuses a host inside the network, an odd port, and callers without system:admin", async () => {
    const base = { tls: "starttls", user: null, fromAddress: "a@carrier.example" };
    const bad = await send(owner, "PUT", "/v1/system/email/smtp", { ...base, host: "10.0.0.5", port: 587 });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("private or reserved");
    expect(
      (await send(owner, "PUT", "/v1/system/email/smtp", { ...base, host: "93.184.215.14", port: 22 }))
        .status,
    ).toBe(400);
    expect((await send(dispatcher, "GET", "/v1/system/email")).status).toBe(403);
    expect((await send(dispatcher, "POST", "/v1/system/email/test", { to: "a@example.com" })).status).toBe(
      403,
    );
  });
});

describe("the brand", () => {
  it("sets a display name, Reply-To and logo, serves the logo publicly and attaches it inline", async () => {
    const b = await ok(
      send(owner, "PATCH", "/v1/system/brand", { displayName: "Acme Trucking", replyTo: "Ops@Acme.example" }),
    );
    expect(b).toMatchObject({ name: "Acme Trucking", replyTo: "ops@acme.example", logo: null });
    const withLogo = await ok(send(owner, "PUT", "/v1/system/brand/logo", new Uint8Array(PNG), "image/png"));
    expect(withLogo.logo).toMatchObject({ mediaType: "image/png", width: 1, height: 1 });
    const img = await t.app.request(withLogo.logo.url);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(img.headers.get("cache-control")).toContain("immutable");
    expect(img.headers.get("access-control-allow-origin")).toBe("*");
    expect(Buffer.from(await img.arrayBuffer()).equals(PNG)).toBe(true);
    expect((await t.app.request(`/brand/logo/${"0".repeat(64)}.png`)).status).toBe(404);

    await ok(send(owner, "POST", "/v1/system/email/test", { to: "logo@example.com" }), 202);
    await drain();
    const m = sent.at(-1)?.m as OutboundMessage;
    expect(m.from.name).toBe("Acme Trucking");
    expect(m.replyTo).toBe("ops@acme.example");
    expect(m.html).toContain('src="cid:logo"');
    expect(m.attachments).toEqual([expect.objectContaining({ cid: "logo", contentType: "image/png" })]);
  });

  it("refuses anything but a small PNG, JPEG or WebP", async () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>');
    const r = await send(owner, "PUT", "/v1/system/brand/logo", svg, "image/png");
    expect(r.status).toBe(400);
    const huge = Buffer.from(PNG);
    huge.writeUInt32BE(5000, 16);
    expect(
      (await send(owner, "PUT", "/v1/system/brand/logo", new Uint8Array(huge), "image/png")).status,
    ).toBe(400);
    await ok(send(owner, "DELETE", "/v1/system/brand/logo"), 204);
    expect((await ok(send(owner, "GET", "/v1/system/brand"))).logo).toBeNull();
  });

  it("escapes the brand name in markup", async () => {
    await ok(send(owner, "PATCH", "/v1/system/brand", { displayName: '<b>"Evil"</b> & Co' }));
    await ok(send(owner, "POST", "/v1/system/email/test", { to: "esc@example.com" }), 202);
    await drain();
    const m = sent.at(-1)?.m as OutboundMessage;
    expect(m.html).toContain("&lt;b&gt;&quot;Evil&quot;&lt;/b&gt; &amp; Co");
    expect(m.html).not.toContain("<b>");
  });
});

describe("suppression rows", () => {
  it("are kept lowercase", async () => {
    const rows = await t.db.select().from(emailSuppression);
    for (const r of rows) expect(r.address).toBe(r.address.toLowerCase());
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/system/email/messages");
  await t.db
    .insert(emailSuppression)
    .values(
      ["b@example.com", "a@example.com", "c@example.com"].map((address) => ({
        address,
        reason: "manual" as const,
      })),
    );
  await expectPages(t.app, owner, "/v1/system/email/suppressions");
});
