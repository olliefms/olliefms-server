import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { jobHandlers } from "../../src/boot.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import * as s from "../../src/db/schema/index.js";
import { type BlobStore, blobStoreFor } from "../../src/documents/blobStore.js";
import { createServiceAccount } from "../../src/idp/serviceAccounts.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { runInTenant } from "../../src/tenancy/context.js";
import { createTenant, setTenantClosure } from "../../src/tenancy/store.js";
import { applyImport } from "../../src/v2import/apply.js";
import { queueUploadPrune } from "../../src/v2import/jobs.js";
import { readExport } from "../../src/v2import/read.js";
import { executeRun } from "../../src/v2import/runs.js";
import { PART_MAX, sweepDropped } from "../../src/v2import/uploads.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// A company bringing its own records in through the API, with the client that
// packages/v2-export sends them with.

const EXPORT = fileURLToPath(new URL("../fixtures/v2-export", import.meta.url));
const CLIENT = new URL("../../packages/v2-export/src/send.ts", import.meta.url).href;
const PASSWORD = "correct horse battery";
const HOME = "http://localhost:3000";
const V2 = "/v1/imports/v2";
const OPTIONS = { payFrom: "all", termsDays: null, customerMap: [], replace: false, discardChanges: false };

type H = Record<string, string>;
// biome-ignore lint/suspicious/noExplicitAny: answers are read loosely here.
type Json = any;

let t: TestApp;
let store: BlobStore;
let runner: JobRunner;
let owner: H;
let agent: { clientId: string; clientSecret: string };
let client: Json;

async function call(method: string, path: string, body?: unknown, headers: H = owner) {
  const raw = body instanceof Uint8Array;
  const res = await t.app.request(`${HOME}${path}`, {
    method,
    headers: {
      ...headers,
      ...(body === undefined
        ? {}
        : { "content-type": raw ? "application/octet-stream" : "application/json" }),
    },
    ...(body === undefined ? {} : { body: raw ? (body as BodyInit) : JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as Json };
}
const slugOf = (r: { body: Json }) => String(r.body.type).split("/").pop();
const work = async () => {
  while (await runner.runOnce("import"));
};
const prune = async () => {
  await queueUploadPrune(t.db);
  while (await runner.runOnce("default"));
  await work();
};
const at = (credential: Json) =>
  client.serverAt(HOME, credential, {
    fetch: (u: string, init?: RequestInit) => t.app.request(u, init),
    wait: work,
  });
const rows = async (table: string) =>
  Number(
    (await t.db.execute<{ n: number }>(sql`select count(*) as n from ${sql.identifier(table)}`)).rows[0]?.n,
  );
const stored = async () => {
  const keys: string[] = [];
  for await (const f of store.list()) keys.push(f.sha256);
  return keys.sort();
};

let partsOfFixture: string[] = [];
// The fixture with one file more, too large to send, that v2 knows of.
const BIG = "b".repeat(64);
function withMore(): string {
  const dir = mkdtempSync(join(tmpdir(), "v2-send-"));
  cpSync(EXPORT, dir, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  const path = join(dir, manifest.tables.blobs.file);
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  const more = { ...JSON.parse(lines[0] as string), id: "big", name: "scan.pdf", checksum: BIG, tags: "[]" };
  const text = `${[...lines, JSON.stringify(more)].join("\n")}\n`;
  writeFileSync(path, text);
  Object.assign(manifest.tables.blobs, {
    rows: lines.length + 1,
    sha256: createHash("sha256").update(text).digest("hex"),
  });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  return dir;
}

beforeAll(async () => {
  const docs = mkdtempSync(join(tmpdir(), "v2-docs-"));
  t = await testApp({ DOCUMENT_STORE_PATH: docs });
  store = blobStoreFor(t.config.documents);
  client = await import(CLIENT);
  partsOfFixture = [...(await client.describe(EXPORT)).parts.keys()];
  await createUser(t, { username: "v2-owner", password: PASSWORD, roles: ["owner"] });
  owner = (await accessTokenFor(t, "v2-owner")).headers;
  agent = await t.db.transaction((tx) =>
    createServiceAccount(tx, t.config, {
      name: "Moving agent",
      scopes: [SCOPE.companyImport],
      allowPrivileged: true,
      authMethod: "client_secret_basic",
      description: null,
    }),
  );
  runner = createJobRunner({
    db: t.db,
    handlers: jobHandlers(t.db, t.config, "test"),
    log: { log() {}, warn() {}, error() {} },
  });
});
afterAll(async () => {
  await t?.stop();
});

describe("who may", () => {
  it("lets owners and programs given company:import, nobody else", async () => {
    await createUser(t, { username: "v2-manager", password: PASSWORD, roles: ["fleet_manager"] });
    const manager = (await accessTokenFor(t, "v2-manager")).headers;
    expect((await call("GET", V2, undefined, manager)).status).toBe(403);
    expect((await call("GET", V2, undefined, {})).status).toBe(401);
    expect((await call("GET", V2)).body).toMatchObject({ imported: false, upload: null, runs: [] });
    await expect(at({ clientId: agent.clientId, clientSecret: "wrong" }).discard()).rejects.toThrow(
      /signing in/,
    );
  });
});

describe("sending the export", () => {
  const pdf = new TextEncoder().encode("%PDF-1.4 one");
  const sha = createHash("sha256").update(pdf).digest("hex");
  const tiny = (files: unknown) => ({ format: "olliefms-v2-export", version: 1, tables: {}, files });

  it("takes only the bytes that were announced", async () => {
    expect((await call("PUT", `${V2}/parts/${sha}`, pdf)).status).toBe(404);
    expect(slugOf(await call("POST", `${V2}/trials`, {}))).toBe("not-found");
    const started = await call("PUT", `${V2}/export`, tiny([{ sha256: sha, size: pdf.length }]));
    expect(started.status, started.text).toBe(200);
    expect(started.body.upload).toMatchObject({ complete: false, missing: [sha] });
    expect((await call("PUT", `${V2}/parts/${sha}`, new Uint8Array(pdf.length))).status).toBe(400);
    expect((await call("PUT", `${V2}/parts/${sha}`, new Uint8Array(PART_MAX + 1))).status).toBe(413);
    expect(slugOf(await call("POST", `${V2}/trials`, {}))).toBe("upload-incomplete");
    expect((await call("PUT", `${V2}/parts/${sha}`, pdf)).status).toBe(204);
    expect((await call("PUT", `${V2}/parts/${sha}`, pdf)).status).toBe(204);
    expect((await call("GET", V2)).body.upload).toMatchObject({ complete: true, missing: [] });
    expect(await stored()).toEqual([sha]);
  });

  it("keeps the parts through a document purge, and deletes those another export lacks", async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const { utimesSync } = await import("node:fs");
    const old = new Date(Date.now() - 3 * 86_400_000);
    utimesSync(join(t.config.documents.path as string, sha.slice(0, 2), sha.slice(2, 4), sha), old, old);
    const purged = await cli(t, ["document", "purge", "--archived-before", yesterday], {
      env: { DOCUMENT_STORE_PATH: t.config.documents.path as string },
    });
    expect(purged.code, purged.stderr).toBe(0);
    expect(await stored()).toEqual([sha]);
    const again = await call("PUT", `${V2}/export`, tiny([{ sha256: sha, size: pdf.length }]));
    expect(again.body.upload.complete).toBe(true);
    expect((await call("PUT", `${V2}/export`, tiny(null))).body.upload.parts.total).toBe(0);
    await work();
    expect(await stored()).toEqual([]);
  });

  it("refuses more than it can take, and what is not an export", async () => {
    const table = { rows: 1, sha256: sha, parts: Array(5).fill({ sha256: sha, size: PART_MAX }) };
    expect((await call("PUT", `${V2}/export`, { ...tiny(null), tables: { loads: table } })).status).toBe(413);
    const many = Array.from({ length: 900 }, (_, i) => ({
      sha256: i.toString(16).padStart(64, "0"),
      size: 25_000_000,
    }));
    expect((await call("PUT", `${V2}/export`, tiny(many))).status).toBe(413);
    expect((await call("PUT", `${V2}/export`, { ...tiny(null), version: 2 })).status).toBe(400);
    const twice = [
      { sha256: sha, size: 1 },
      { sha256: sha, size: 2 },
    ];
    expect((await call("PUT", `${V2}/export`, tiny(twice))).status).toBe(400);
  });
});

describe("a whole move, by an agent", () => {
  let trial: Json;

  it("sends, tries, and saves nothing", async () => {
    const dir = withMore();
    const server = at(agent);
    await server.send(dir);
    // BIG is announced by v2's own record only, so say it is there and too large.
    const { manifest } = await client.describe(dir);
    manifest.files.push({ sha256: BIG, size: PART_MAX + 1 });
    const state = await call("PUT", `${V2}/export`, manifest);
    expect(state.body.upload.complete).toBe(true);

    trial = await server.trial({ ...OPTIONS, payFrom: null });
    expect(trial).toMatchObject({ kind: "trial", status: "succeeded", by: { name: "Moving agent" } });
    expect(trial.summary.counts.load).toBeGreaterThan(0);
    for (const m of trial.summary.totals) expect(m.v3).toBeCloseTo(m.v2, 2);
    expect(await rows("load")).toBe(0);
    const report = await server.report(trial.id);
    expect(report.text).toMatch(/^TRIAL RUN/);
    expect(report.text).toContain("payFrom");
    expect(report.text).not.toMatch(/--|olliefms (user|v2)/);
    expect(report.issues).toContainEqual(
      expect.objectContaining({ record: "scan.pdf", what: expect.stringContaining("larger") }),
    );
    expect(report.customers.length).toBeGreaterThan(0);
  });

  it("asks which pay is owed before it imports", async () => {
    expect(trial.summary.unsettled.count).toBeGreaterThan(0);
    expect(slugOf(await call("POST", `${V2}/trials/${trial.id}/import`))).toBe("pay-from-needed");
    expect((await call("POST", `${V2}/trials`, { payFrom: "2026-02-31" })).status).toBe(400);
    expect((await call("POST", `${V2}/trials`, { discardChanges: true })).status).toBe(400);
  });

  it("does one thing at a time, and the same request once", async () => {
    const keyed = { ...owner, "idempotency-key": "one" };
    const first = await call("POST", `${V2}/trials`, { payFrom: "all" }, keyed);
    expect(first.status, first.text).toBe(202);
    expect((await call("POST", `${V2}/trials`, { payFrom: "all" }, keyed)).body.id).toBe(first.body.id);
    expect(slugOf(await call("POST", `${V2}/trials`, {}))).toBe("import-running");
    expect(slugOf(await call("DELETE", `${V2}/export`))).toBe("import-running");
    expect((await call("GET", `${V2}/runs/${first.body.id}/report`)).status).toBe(404);
    await work();
    trial = (await call("GET", `${V2}/runs/${first.body.id}`)).body;
    expect(trial.status).toBe("succeeded");
  });

  it("never names a file that was deleted while it was imported", async () => {
    const queued = await call("POST", `${V2}/trials/${trial.id}/import`);
    const made: string[] = [];
    // A purge takes the PDFs made of text files before the import names them.
    const purged = new Proxy(store, {
      get: (of, key) =>
        key === "put"
          ? async (sha: string, bytes: Uint8Array) => {
              made.push(sha);
              await of.put(sha, bytes);
              await of.delete(sha);
            }
          : (Reflect.get(of, key).bind?.(of) ?? Reflect.get(of, key)),
    });
    await expect(executeRun(t.db, purged, queued.body.id, { external: false })).rejects.toThrow(
      /run it again/,
    );
    expect(made.length).toBeGreaterThan(0);
    expect(await rows("load")).toBe(0);
    await t.db.execute(sql`delete from job where kind = 'v2.import'`);
    await prune();
    expect((await call("GET", `${V2}/runs/${queued.body.id}`)).body.status).toBe("failed");
  });

  it("imports what the trial run showed, once, and audits it", async () => {
    const { rows: audit } = await auditDuring(t, async () => {
      const run = await at(agent).import(trial.id);
      expect(run).toMatchObject({ kind: "import", status: "succeeded", trialId: trial.id });
      expect(run.summary.counts).toEqual(trial.summary.counts);
      // Its runner stalled, and another one takes the job again.
      await executeRun(t.db, store, run.id, { external: false });
    });
    expect(audit.filter((a) => a.command === "v2 import")).toEqual([
      expect.objectContaining({ result: "ok", actorClientId: agent.clientId }),
    ]);
    expect(await rows("load")).toBe(trial.summary.counts.load);
    const docs = (await call("GET", "/v1/documents")).body.items;
    const page = await t.app.request(`${HOME}/v1/documents/${docs[0].id}/pages/1/content`, {
      headers: owner,
    });
    expect(page.status).toBe(200);
    expect((await call("GET", V2)).body.imported).toBe(true);
  });

  it("says why an import is refused, and changes nothing", async () => {
    // The trial run showed the company before the import.
    const again = await call("POST", `${V2}/trials/${trial.id}/import`);
    expect(again.status).toBe(409);
    expect(again.body.detail).toContain("since that trial run");
    const second = await call("POST", `${V2}/trials`, OPTIONS);
    await work();
    const { body } = await call("GET", `${V2}/runs/${second.body.id}`);
    expect(body).toMatchObject({ status: "failed", summary: null, failure: { reason: "already-imported" } });
    expect(body.failure.detail).not.toContain("--");
    await expect(at(agent).trial(OPTIONS)).rejects.toThrow(/already has an import/);
    const replaced = await at(agent).trial({ ...OPTIONS, replace: true });
    expect(replaced.summary.replaced).toBeGreaterThan(0);
  });

  it("asks for a part again when the store lost it", async () => {
    const good = await at(agent).trial({ ...OPTIONS, replace: true });
    const [part] = await t.db
      .select()
      .from(s.v2UploadPart)
      .where(eq(s.v2UploadPart.mediaType, "application/pdf"));
    const bytes = (await store.get(part?.sha256 as string)) as Uint8Array;
    await store.delete(part?.sha256 as string);
    await expect(at(agent).trial({ ...OPTIONS, replace: true })).rejects.toThrow(/only what is missing/);
    expect((await call("GET", V2)).body.upload.missing).toEqual([part?.sha256]);
    expect((await call("PUT", `${V2}/parts/${part?.sha256}`, bytes)).status).toBe(204);
    expect((await at(agent).import(good.id)).status).toBe("succeeded");
  });

  it("deletes the export, and keeps what was imported", async () => {
    const before = await stored();
    const named = (await t.db.select().from(s.blob)).map((b) => b.sha256).sort();
    expect(before.length).toBeGreaterThan(named.length);
    await at(agent).discard();
    await work();
    expect(await stored()).toEqual(named);
    expect((await call("GET", V2)).body).toMatchObject({ upload: null, imported: true });
    expect((await call("DELETE", `${V2}/export`)).status).toBe(204);
    expect(slugOf(await call("POST", `${V2}/trials/${trial.id}/import`))).toBe("not-found");
  });
});

describe("an export left lying", () => {
  it("is deleted after 30 days, with old trial runs, and imports stay listed", async () => {
    await at(agent).send(EXPORT);
    const kept = (await t.db.select().from(s.blob)).map((b) => b.sha256).sort();
    await prune();
    expect(await t.db.select().from(s.v2Upload)).toHaveLength(1);
    const old = new Date(Date.now() - 31 * 86_400_000);
    await t.db.update(s.v2Upload).set({ usedAt: old });
    await t.db.update(s.v2ImportRun).set({ finishedAt: old });
    await prune();
    expect(await t.db.select().from(s.v2Upload)).toHaveLength(0);
    expect(await stored()).toEqual(kept);
    const left = await t.db.select().from(s.v2ImportRun);
    expect(left.length).toBeGreaterThan(0);
    expect(left.every((r) => r.kind === "import" && r.status === "succeeded")).toBe(true);
  });
});

describe("when things go wrong", () => {
  it("deletes files later when the store refuses, and with the server restarted", async () => {
    await at(agent).send(EXPORT);
    const kept = (await t.db.select().from(s.blob)).map((b) => b.sha256).sort();
    await at(agent).discard();
    const broken = { ...store, delete: () => Promise.reject(new Error("no")) } as unknown as BlobStore;
    broken.has = (k) => store.has(k);
    await expect(sweepDropped(t.db, broken, 500)).rejects.toThrow("no");
    expect((await stored()).length).toBeGreaterThan(kept.length);
    expect((await call("GET", V2)).body.upload).toBeNull();
    await prune();
    expect(await stored()).toEqual(kept);
    expect(await t.db.select().from(s.v2UploadPart)).toEqual([]);
  });

  it("takes a part again that was dropped and not deleted yet", async () => {
    const pdf = new TextEncoder().encode("%PDF-1.4 two");
    const sha = createHash("sha256").update(pdf).digest("hex");
    const m = {
      format: "olliefms-v2-export",
      version: 1,
      tables: {},
      files: [{ sha256: sha, size: pdf.length }],
    };
    await call("PUT", `${V2}/export`, m);
    await call("PUT", `${V2}/parts/${sha}`, pdf);
    await call("DELETE", `${V2}/export`);
    expect((await call("PUT", `${V2}/parts/${sha}`, pdf)).status).toBe(404);
    expect((await call("PUT", `${V2}/export`, m)).body.upload.missing).toEqual([sha]);
    expect((await call("PUT", `${V2}/parts/${sha}`, pdf)).status).toBe(204);
    await work();
    expect(await stored()).toContain(sha);
    await at(agent).discard();
    await work();
    expect(await stored()).not.toContain(sha);
  });

  it("ends a run that lost its job, and goes on", async () => {
    await at(agent).send(EXPORT);
    const run = await call("POST", `${V2}/trials`, { ...OPTIONS, replace: true });
    await t.db.execute(sql`delete from job where kind = 'v2.import'`);
    const next = await call("POST", `${V2}/trials`, { ...OPTIONS, replace: true });
    expect(next.status, next.text).toBe(202);
    expect((await call("GET", `${V2}/runs/${run.body.id}`)).body.status).toBe("failed");
    await work();
    expect((await call("GET", `${V2}/runs/${next.body.id}`)).body.status).toBe("succeeded");
  });

  it("leaves a damaged file out and says so", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-damaged-"));
    cpSync(EXPORT, dir, { recursive: true });
    const { manifest } = await client.describe(dir);
    const sha = manifest.files[0].sha256;
    writeFileSync(join(dir, "files", sha.slice(0, 2), sha.slice(2, 4), sha), "cut");
    const said: string[] = [];
    const state = await client
      .serverAt(HOME, agent, {
        fetch: (u: string, init?: RequestInit) => t.app.request(u, init),
        wait: work,
        log: (l: string) => said.push(l),
      })
      .send(dir);
    expect(state.upload.complete).toBe(true);
    expect(said.join("\n")).toContain(sha);
  });

  it("deletes a closed company's export when its time is up", async () => {
    const gone = await createTenant(t.db, { slug: "gone", name: "Gone" });
    const [me] = await t.db.select().from(s.customer).limit(1);
    const pdf = new TextEncoder().encode("%PDF-1.4 three");
    const sha256 = createHash("sha256").update(pdf).digest("hex");
    const long = new Date(Date.now() - 31 * 86_400_000);
    await runInTenant(gone.id, async () => {
      const createdBy = me?.createdBy as string;
      await t.db.insert(s.v2Upload).values({ manifest: {}, digest: "x", createdBy, usedAt: long });
      await t.db.insert(s.v2UploadPart).values({ sha256, size: pdf.length, receivedAt: long });
      await store.put(sha256, pdf);
    });
    const closure = { from: long, reason: "canceled" as const, recordsKeptUntil: null };
    await t.db.transaction((tx) => setTenantClosure(tx, gone.id, closure));
    await prune();
    await runInTenant(gone.id, async () => {
      expect(await t.db.select().from(s.v2Upload)).toEqual([]);
      expect(await stored()).toEqual([]);
    });
  });
});

describe("the client", () => {
  it("renews a token that several sends found expired", async () => {
    let tokens = 0;
    const got = new Set<string>();
    const parts = partsOfFixture;
    const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const fake = async (u: string, init?: RequestInit) => {
      if (u.endsWith("oauth-protected-resource"))
        return answer({ resource: HOME, authorization_servers: ["http://localhost:3000"] });
      if (u.endsWith("oauth-authorization-server")) return answer({}, 404);
      if (u.endsWith("openid-configuration")) return answer({ token_endpoint: `${HOME}/token` });
      if (u.endsWith("/token")) return answer({ access_token: `t${++tokens}`, expires_in: 900 });
      const state = { parts: { total: 1, received: 0 }, complete: false };
      const missing = parts.filter((p) => !got.has(p));
      if (!u.includes("/parts/")) return answer({ maxPartBytes: 1, upload: { ...state, missing } });
      await new Promise((r) => setTimeout(r, 5));
      if (new Headers(init?.headers).get("authorization") === "Bearer t1") return answer({}, 401);
      got.add(u.split("/").pop() as string);
      return new Response(null, { status: 204 });
    };
    await client.serverAt(HOME, agent, { fetch: fake, wait: async () => {} }).send(EXPORT);
    expect(got.size).toBe(parts.length);
    expect(tokens).toBeLessThanOrEqual(3);
  });

  it("sends the secret to no address that is not https", async () => {
    const asked: string[] = [];
    const fake = async (u: string) => {
      asked.push(u);
      return new Response(
        JSON.stringify({ resource: "x", authorization_servers: ["http://login.example.com"] }),
      );
    };
    await expect(
      client.serverAt("https://fms.example.com", agent, { fetch: fake }).send(EXPORT),
    ).rejects.toThrow(/no safe address/);
    expect(asked).toHaveLength(1);
  });
});

describe("other companies on the server", () => {
  it("see nothing of it, and go on writing while an import is replaced", async () => {
    const other = await createTenant(t.db, { slug: "other", name: "Other" });
    await runInTenant(other.id, async () => {
      expect(await t.db.select().from(s.v2ImportRun)).toEqual([]);
    });
    const v2 = await readExport(EXPORT);
    const [me] = await t.db.select().from(s.customer).limit(1);
    await expect(
      t.db.transaction(async (tx) => {
        await applyImport(tx, v2, {
          now: new Date(),
          payFrom: "all",
          termsDays: null,
          customerMap: new Map(),
          files: new Map(),
          replace: true,
          discardChanges: true,
          dryRun: true,
          store: null,
        });
        await runInTenant(other.id, () =>
          t.db.transaction(async (theirs) => {
            await theirs.execute(sql`set local lock_timeout = '2s'`);
            await theirs.insert(s.customer).values({ name: "Theirs", createdBy: me?.createdBy as string });
          }),
        );
        throw new Error("undone");
      }),
    ).rejects.toThrow("undone");
    await runInTenant(other.id, async () => expect(await t.db.select().from(s.customer)).toHaveLength(1));
  });
});
