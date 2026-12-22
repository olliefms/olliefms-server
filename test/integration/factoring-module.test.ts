import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { jobHandlers } from "../../src/boot.js";
import { invoiceDelivery, job } from "../../src/db/schema/index.js";
import { scanFactoring } from "../../src/factoring/scan.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import {
  defineModule,
  type FactoringSubmission,
  type FactorReportEntry,
  RetryLater,
} from "../../src/module-api/index.js";
import { loadModules } from "../../src/modules/load.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// A factoring backend (module interface 0.3.0): schedules submitted through
// the factor's module, and its reports read into the ledger.

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };

const factorSystem = {
  submitted: [] as FactoringSubmission[],
  busy: 0,
  refuse: false,
  report: [] as FactorReportEntry[],
};
const factorModule = defineModule({
  name: "acme_factor",
  title: "Acme Factoring",
  publisher: "test",
  version: "1.0.0",
  license: "Apache-2.0",
  coreApi: "^0.3.0",
  factoring: {
    async submit(s) {
      if (factorSystem.busy > 0) {
        factorSystem.busy--;
        throw new RetryLater("down", 1);
      }
      if (factorSystem.refuse) throw new Error("debtor not approved");
      factorSystem.submitted.push(s);
      return { reference: `ACME-${s.schedule.number}` };
    },
    async report() {
      return factorSystem.report;
    },
  },
});

let t: TestApp;
let owner: H;
let runner: JobRunner;

beforeAll(async () => {
  const modules = await loadModules(["acme-in-test"], async () => ({ default: factorModule }));
  t = await testApp({ MODULES_SECRET_KEY: randomBytes(32).toString("base64") }, { modules });
  await createUser(t, { username: "fm-owner", password: PASSWORD, roles: ["owner"] });
  owner = (await accessTokenFor(t, "fm-owner")).headers;
  runner = createJobRunner({
    db: t.db,
    handlers: jobHandlers(t.db, t.config, "test", t.modules ? { modules: t.modules } : {}),
    log: { log() {}, warn() {}, error() {} },
  });
});
afterAll(async () => {
  await t?.stop();
});

function send(method: string, path: string, body?: unknown) {
  return t.app.request(path, {
    method,
    headers: { ...owner, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function ok(res: Response | Promise<Response>, status = 200): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as Rec;
}
// Runs the factoring jobs that are due, moving retries to now.
async function drain() {
  for (let i = 0; i < 20; i++) {
    await t.db
      .update(job)
      .set({ runAfter: new Date() })
      .where(and(eq(job.status, "queued"), eq(job.kind, "factoring.submit")));
    await t.db
      .update(job)
      .set({ runAfter: new Date() })
      .where(and(eq(job.status, "queued"), eq(job.kind, "factoring.report")));
    if (!(await runner.runOnce("delivery"))) return;
  }
}

async function setup() {
  const f = await ok(
    send("POST", "/v1/factors", {
      name: `Acme ${randomBytes(3).toString("hex")}`,
      remitTo: { line1: "PO Box 1", city: "Dallas", state: "TX" },
      module: "acme_factor",
      advanceRate: 95,
      feePercent: 2,
      reservePercent: 3,
    }),
    201,
  );
  const c = await ok(
    send("POST", "/v1/customers", { name: `Debtor ${randomBytes(3).toString("hex")}` }),
    201,
  );
  await ok(send("PUT", `/v1/customers/${c.id}/factoring`, { mode: "factored", factorId: f.id }));
  const l = await ok(
    send("POST", "/v1/loads", {
      customerId: c.id,
      kind: "administrative",
      rateItems: [{ type: "other", description: "Guarantee", amount: 2000 }],
    }),
    201,
  );
  const inv = await ok(send("POST", "/v1/invoices", { loadId: l.id, invoicedOn: "2026-11-01" }), 201);
  const s = await ok(send("POST", "/v1/factoring/schedules", { factorId: f.id, invoiceIds: [inv.id] }), 201);
  return { f, inv, s };
}

describe("a factoring backend", () => {
  it("refuses a module that is not loaded", async () => {
    const r = await send("POST", "/v1/factors", {
      name: "Nobody",
      remitTo: { line1: "1 St", city: "Austin", state: "TX" },
      module: "nope",
      advanceRate: 90,
      feePercent: 3,
      reservePercent: 7,
    });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}module-unavailable`);
  });

  it("submits through the module once it is enabled, retrying while the factor is down", async () => {
    await ok(send("PATCH", "/v1/modules/acme_factor", { enabled: true }));
    const { inv, s } = await setup();
    factorSystem.busy = 1;
    const queued = await ok(send("POST", `/v1/factoring/schedules/${s.id}/submit`, { method: "module" }));
    expect(queued).toMatchObject({ status: "submitting", submitted: null });
    // Not a draft any more.
    expect((await send("DELETE", `/v1/factoring/schedules/${s.id}/invoices/${inv.id}`)).status).toBe(409);
    await drain();
    const done = await ok(send("GET", `/v1/factoring/schedules/${s.id}`));
    expect(done).toMatchObject({ status: "submitted", submitted: { method: "module", reference: "ACME-1" } });
    const sub = factorSystem.submitted.at(-1);
    expect(sub?.invoices).toMatchObject([{ id: inv.id, amount: 2000 }]);
    expect(sub?.invoices[0]?.files[0]?.contentType).toBe("application/pdf");
    expect(sub?.schedule.pdf.content.length).toBeGreaterThan(100);
    const [d] = await t.db.select().from(invoiceDelivery).where(eq(invoiceDelivery.invoiceId, inv.id));
    expect(d).toMatchObject({ method: "factoring", status: "sent", reference: "ACME-1" });
  });

  it("puts a schedule the module refused back to draft, with the reason", async () => {
    const { s } = await setup();
    factorSystem.refuse = true;
    await ok(send("POST", `/v1/factoring/schedules/${s.id}/submit`, { method: "module" }));
    await drain();
    factorSystem.refuse = false;
    expect(await ok(send("GET", `/v1/factoring/schedules/${s.id}`))).toMatchObject({
      status: "draft",
      submitError: expect.stringContaining("debtor not approved"),
    });
    // And it goes the second time.
    await ok(send("POST", `/v1/factoring/schedules/${s.id}/submit`, { method: "module" }));
    await drain();
    expect(await ok(send("GET", `/v1/factoring/schedules/${s.id}`))).toMatchObject({
      status: "submitted",
      submitError: null,
    });
  });

  it("reads the factor's report into the ledger once per reference", async () => {
    const { f, inv, s } = await setup();
    await ok(send("POST", `/v1/factoring/schedules/${s.id}/submit`, { method: "module" }));
    await drain();
    // 2000 at 95% after a 2% fee, 3% held: 1940 - 40.
    await ok(send("POST", `/v1/factoring/schedules/${s.id}/fund`, { fundedOn: "2026-11-03", deposit: 1900 }));
    factorSystem.report = [
      {
        reference: "R-1",
        kind: "reserve_release",
        amount: 60,
        on: "2026-11-20",
        invoiceNumber: String(inv.invoiceNumber),
      },
      {
        reference: "R-2",
        kind: "chargeback",
        amount: 1900,
        on: "2026-11-21",
        invoiceNumber: String(inv.invoiceNumber),
      },
      { reference: "", kind: "other_fee", amount: 1, on: "2026-11-21" },
    ];
    await scanFactoring(t.db, new Date("2026-11-22T18:00:00Z"), 0);
    await drain();
    // Reported again the next day: nothing doubles.
    await scanFactoring(t.db, new Date("2026-11-23T18:00:00Z"), 0);
    await drain();
    const ledger = await ok(send("GET", `/v1/factors/${f.id}/ledger`));
    const reported = (ledger.items as Rec[]).filter((e) => e.reference);
    expect(reported.map((e) => [e.reference, e.kind, e.amount, e.createdBy])).toEqual([
      ["R-1", "reserve_release", 60, null],
      ["R-2", "chargeback", 1900, null],
    ]);
    // The chargeback ended the assignment.
    expect(await ok(send("GET", `/v1/invoices/${inv.id}`))).toMatchObject({ factorId: null });
  });
});
