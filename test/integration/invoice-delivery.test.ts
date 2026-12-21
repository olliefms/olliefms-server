import { PDFDocument } from "pdf-lib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { job } from "../../src/db/schema/index.js";
import { blobStoreFor } from "../../src/documents/blobStore.js";
import { emailHandler } from "../../src/email/send.js";
import { EmailSendError, type EmailTransport, type OutboundMessage } from "../../src/email/transport.js";
import { jpegOrientation } from "../../src/invoices/delivery.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Invoice PDFs and their delivery (decisions IV1 to IV6), and the settlement
// statement PDF: rendering and versions, sending by email with the customer's
// documents, recording portal and mail sendings, and failures.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

let t: TestApp;
let runner: JobRunner;
let owner: H;
let noRates: H;
const sent: OutboundMessage[] = [];
let answer: Error | null = null;

// A 1x1 PNG.
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
    "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
  "hex",
);
let POD: Uint8Array;

beforeAll(async () => {
  t = await testApp({ EMAIL_PROVIDER: "log", EMAIL_FROM: "billing@olliefms.example" });
  const fake: EmailTransport = {
    kind: "smtp",
    async send(m) {
      sent.push(m);
      if (answer) throw answer;
      return { response: "250 ok" };
    },
  };
  runner = createJobRunner({
    db: t.db,
    log: { log() {}, warn() {}, error() {} },
    handlers: [
      emailHandler(t.db, {
        config: t.config,
        blobs: blobStoreFor(t.config.documents),
        serverTransport: async () => fake,
      }),
    ],
  });
  await createUser(t, { username: "iv-owner", password: PASSWORD, roles: ["owner"] });
  owner = (await accessTokenFor(t, "iv-owner")).headers;
  noRates = (await accessTokenFor(t, "iv-owner", [SCOPE.loadsRead, SCOPE.loadsInvoice])).headers;
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  doc.addPage([612, 792]);
  POD = await doc.save();
});
afterAll(async () => {
  await t?.stop();
});
beforeEach(() => {
  sent.length = 0;
  answer = null;
});

const drain = async () => {
  while (await runner.runOnce("delivery")) {}
};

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
  return (await r.json()) as Rec;
}

async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

function upload(metadata: unknown, pages: Uint8Array[]) {
  const form = new FormData();
  form.set("metadata", JSON.stringify(metadata));
  pages.forEach((p, i) => {
    form.append("page", new Blob([p as Uint8Array<ArrayBuffer>]), `scan-${i + 1}`);
  });
  return t.app.request("/v1/documents", { method: "POST", headers: owner, body: form });
}

let n = 0;
const newCustomer = (extra: Record<string, unknown> = {}) =>
  ok(send(owner, "POST", "/v1/customers", { name: `Broker ${++n}`, ...extra }), 201);

const billable = async (customerId: string) =>
  ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      kind: "administrative",
      customerRef: `PO-${n}`,
      rateItems: [{ type: "other", description: "Weekly guarantee", amount: 1500 }],
    }),
    201,
  );

const pdfOf = async (path: string, h: H = owner) => {
  const r = await t.app.request(path, { headers: h });
  return {
    status: r.status,
    type: r.headers.get("content-type"),
    bytes: new Uint8Array(await r.arrayBuffer()),
  };
};

describe("invoice PDF (IV2)", () => {
  it("renders one at issue and a new version only when what it prints changes", async () => {
    const c = await newCustomer({ invoiceEmails: ["ap@broker.example"] });
    const load = await billable(c.id);
    const inv = await ok(send(owner, "POST", "/v1/invoices", { loadId: load.id }), 201);
    expect(inv.pdf).toEqual({ version: 1, url: `/v1/invoices/${inv.id}/pdf` });
    expect(inv.lastSentAt).toBeNull();
    const first = await pdfOf(`/v1/invoices/${inv.id}/pdf`);
    expect(first.status).toBe(200);
    expect(first.type).toBe("application/pdf");
    expect((await PDFDocument.load(first.bytes)).getPageCount()).toBe(1);

    // Later, with nothing printed changed: the same bytes, no new version.
    await new Promise((r) => setTimeout(r, 1100));
    const same = await ok(send(owner, "PATCH", `/v1/invoices/${inv.id}`, { dueOn: inv.dueOn }));
    expect(same.pdf).toMatchObject({ version: 1 });
    const changed = await ok(send(owner, "PATCH", `/v1/invoices/${inv.id}`, { notes: "Remit by ACH" }));
    expect(changed.pdf).toMatchObject({ version: 2 });
    const old = await pdfOf(`/v1/invoices/${inv.id}/pdf?version=1`);
    expect(Buffer.from(old.bytes).equals(Buffer.from(first.bytes))).toBe(true);
    expect((await pdfOf(`/v1/invoices/${inv.id}/pdf?version=3`)).status).toBe(404);
  });

  it("needs rates:read, since it prints the charges", async () => {
    const c = await newCustomer();
    const load = await billable(c.id);
    const inv = await ok(send(owner, "POST", "/v1/invoices", { loadId: load.id }), 201);
    const seen = await ok(send(noRates, "GET", `/v1/invoices/${inv.id}`));
    expect(seen.pdf).toBeUndefined();
    expect((await pdfOf(`/v1/invoices/${inv.id}/pdf`, noRates)).status).toBe(404);
  });
});

describe("sending (IV1, IV3 to IV5)", () => {
  it("emails one combined PDF with the required documents, then marks it sent", async () => {
    const c = await newCustomer({
      invoiceEmails: ["ap@broker.example", "billing@broker.example"],
      requiredDocuments: ["pod"],
    });
    const load = await billable(c.id);
    await ok(upload({ type: "pod", links: [{ kind: "load", id: load.id }] }, [POD]), 201);
    const inv = await ok(send(owner, "POST", "/v1/invoices", { loadId: load.id }), 201);
    const d = await ok(send(owner, "POST", `/v1/invoices/${inv.id}/send`, {}), 201);
    expect(d).toMatchObject({
      method: "email",
      status: "queued",
      recipients: ["ap@broker.example", "billing@broker.example"],
      packaging: "combined",
      pdfVersion: 1,
    });
    expect(d.files).toEqual([`Invoice-${inv.invoiceNumber}-Load-${(inv.load as Rec).loadNumber}.pdf`]);
    await drain();
    expect(sent.map((m) => m.to).sort()).toEqual(["ap@broker.example", "billing@broker.example"]);
    const files = sent[0]?.attachments.filter((a) => !a.cid) ?? [];
    expect(files).toHaveLength(1);
    // The invoice's page, then the POD's two.
    expect((await PDFDocument.load(files[0]?.content as Buffer)).getPageCount()).toBe(3);
    expect(sent[0]?.subject).toContain(String(inv.invoiceNumber));
    const list = await ok(send(owner, "GET", `/v1/invoices/${inv.id}/deliveries`));
    expect((list.items as Rec[])[0]).toMatchObject({ id: d.id, status: "sent" });
    expect((await ok(send(owner, "GET", `/v1/invoices/${inv.id}`))).lastSentAt).not.toBeNull();
  });

  it("sends each file apart when the customer asks, images included", async () => {
    const c = await newCustomer({
      invoiceEmails: ["ap@apart.example"],
      requiredDocuments: ["bol"],
      invoiceDelivery: { attachments: "separate" },
    });
    const load = await billable(c.id);
    await ok(upload({ type: "bol", links: [{ kind: "load", id: load.id }] }, [PNG]), 201);
    const inv = await ok(send(owner, "POST", "/v1/invoices", { loadId: load.id }), 201);
    const d = await ok(
      send(owner, "POST", `/v1/invoices/${inv.id}/send`, { to: ["Other@Apart.example"] }),
      201,
    );
    expect(d.recipients).toEqual(["other@apart.example"]);
    await drain();
    const files = sent[0]?.attachments.filter((a) => !a.cid) ?? [];
    expect(files.map((f) => f.contentType)).toEqual(["application/pdf", "image/png"]);
  });

  it("sends a summary invoice with each load's own documents, named by load", async () => {
    const c = await newCustomer({
      invoiceEmails: ["ap@summary.example"],
      requiredDocuments: ["pod"],
      podFromBol: true,
      invoiceDelivery: { attachments: "separate" },
    });
    const a = await billable(c.id);
    const b = await billable(c.id);
    await ok(upload({ type: "pod", links: [{ kind: "load", id: a.id }] }, [PNG]), 201);
    await ok(upload({ type: "bol", links: [{ kind: "load", id: b.id }] }, [PNG]), 201);
    const inv = await ok(send(owner, "POST", "/v1/invoices", { loadIds: [a.id, b.id] }), 201);
    const d = await ok(send(owner, "POST", `/v1/invoices/${inv.id}/send`, {}), 201);
    expect(d.files).toEqual([
      `Invoice-${inv.invoiceNumber}.pdf`,
      `pod-${a.loadNumber}-1.png`,
      `bol-${b.loadNumber}-2.png`,
    ]);
    await drain();
    const mail = sent.find((m) => m.to === "ap@summary.example");
    expect(mail?.subject).toContain("2 loads");
    expect(mail?.attachments.filter((x) => !x.cid)).toHaveLength(3);
  });

  it("issues and sends in one call, or on issue when the customer is set to", async () => {
    const auto = await newCustomer({
      invoiceEmails: ["ap@auto.example"],
      invoiceDelivery: { autoSend: true },
    });
    const a = await ok(send(owner, "POST", "/v1/invoices", { loadId: (await billable(auto.id)).id }), 201);
    expect((await ok(send(owner, "GET", `/v1/invoices/${a.id}/deliveries`))).items).toHaveLength(1);
    const plain = await newCustomer({ invoiceEmails: ["ap@plain.example"] });
    const b = await ok(send(owner, "POST", "/v1/invoices", { loadId: (await billable(plain.id)).id }), 201);
    expect((await ok(send(owner, "GET", `/v1/invoices/${b.id}/deliveries`))).items).toHaveLength(0);
    const c = await ok(
      send(owner, "POST", "/v1/invoices", { loadId: (await billable(plain.id)).id, send: true }),
      201,
    );
    expect((await ok(send(owner, "GET", `/v1/invoices/${c.id}/deliveries`))).items).toHaveLength(1);
    // An automatic send that can't go leaves the invoice issued, with a
    // failed sending and the office told.
    const nowhere = await newCustomer({ invoiceDelivery: { method: "email", autoSend: true } });
    const d = await ok(send(owner, "POST", "/v1/invoices", { loadId: (await billable(nowhere.id)).id }), 201);
    const failed = (await ok(send(owner, "GET", `/v1/invoices/${d.id}/deliveries`))).items as Rec[];
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ status: "failed" });
    expect(String(failed[0]?.failure)).toContain("no email addresses");
    const portal = await newCustomer({ invoiceDelivery: { method: "portal" } });
    await refused(
      send(owner, "POST", "/v1/invoices", { loadId: (await billable(portal.id)).id, send: true }),
      409,
      "delivery-not-email",
    );
  });

  it("records a portal upload and a mailing, and never sends a record-only invoice", async () => {
    const c = await newCustomer({
      invoiceDelivery: { method: "portal", portalUrl: "https://portal.example/upload" },
    });
    expect(c.invoiceDelivery).toMatchObject({ method: "portal", effectiveMethod: "portal" });
    const inv = await ok(send(owner, "POST", "/v1/invoices", { loadId: (await billable(c.id)).id }), 201);
    const d = await ok(send(owner, "POST", `/v1/invoices/${inv.id}/send`, { reference: "CONF-7781" }), 201);
    expect(d).toMatchObject({ method: "portal", status: "recorded", reference: "CONF-7781" });
    const m = await ok(
      send(owner, "POST", `/v1/invoices/${inv.id}/send`, { method: "mail", reference: "9400 1000 0000" }),
      201,
    );
    expect(m).toMatchObject({ method: "mail", status: "recorded" });
    expect(sent).toHaveLength(0);

    const bco = await newCustomer({ invoiceEmails: ["ap@bco.example"], invoiceDelivery: { method: "none" } });
    const rec = await ok(send(owner, "POST", "/v1/invoices", { loadId: (await billable(bco.id)).id }), 201);
    await refused(send(owner, "POST", `/v1/invoices/${rec.id}/send`, {}), 409, "delivery-none");
    await refused(
      send(owner, "PATCH", `/v1/customers/${bco.id}`, { invoiceDelivery: { method: "edi" } }),
      400,
      "validation",
    );
  });

  it("refuses an email with no address to send to", async () => {
    const c = await newCustomer({ requiredDocuments: ["pod"] });
    const inv = await ok(send(owner, "POST", "/v1/invoices", { loadId: (await billable(c.id)).id }), 201);
    // An administrative load has no paper to require.
    await refused(
      send(owner, "POST", `/v1/invoices/${inv.id}/send`, { method: "email" }),
      409,
      "no-recipients",
    );
  });

  it("marks a refused email failed and tells whoever invoices", async () => {
    const c = await newCustomer({ invoiceEmails: ["gone@broker.example"] });
    const inv = await ok(send(owner, "POST", "/v1/invoices", { loadId: (await billable(c.id)).id }), 201);
    answer = new EmailSendError("550 no such user", true);
    const d = await ok(send(owner, "POST", `/v1/invoices/${inv.id}/send`, {}), 201);
    await drain();
    const list = await ok(send(owner, "GET", `/v1/invoices/${inv.id}/deliveries`));
    expect((list.items as Rec[]).find((x) => x.id === d.id)).toMatchObject({
      status: "failed",
      failure: "550 no such user",
    });
    // The notice is queued for the fanout job.
    const queued = await t.db.select({ kind: job.kind, payload: job.payload }).from(job);
    expect(
      queued.some(
        (j) => j.kind === "notifications.fanout" && (j.payload as Rec).type === "invoice.delivery_failed",
      ),
    ).toBe(true);
  });
});

describe("photos turned upright", () => {
  it("reads a JPEG's EXIF orientation", () => {
    // SOI, APP1 "Exif" with a big-endian TIFF header and one IFD entry:
    // Orientation (0x0112), SHORT, 1, value 6.
    const app1 = [
      0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6,
      0, 0, 0, 0, 0, 0,
    ];
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, app1.length + 2, ...app1, 0xff, 0xda, 0, 2]);
    expect(jpegOrientation(jpeg)).toBe(6);
    expect(jpegOrientation(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2]))).toBe(1);
  });
});

describe("settlement statement PDF (ST15)", () => {
  it("prints a draft as a draft", async () => {
    const terminal = await ok(
      send(owner, "POST", "/v1/terminals", { name: "Yard", timezone: "America/Chicago", isDefault: true }),
      201,
    );
    const d = await ok(
      send(owner, "POST", "/v1/drivers", { name: "Statement Driver", terminalId: terminal.id }),
      201,
    );
    const s = await ok(
      send(owner, "POST", "/v1/settlements", {
        driverId: d.id,
        periodStart: "2026-12-01",
        periodEnd: "2026-12-07",
      }),
      201,
    );
    const pdf = await pdfOf(`/v1/settlements/${s.id}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.type).toBe("application/pdf");
    expect((await PDFDocument.load(pdf.bytes)).getTitle()).toContain("Draft statement");
  });
});
