import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connect } from "@lancedb/lancedb";
import { ExportError, exportV2 } from "../src/export.ts";

const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const FILE = "%PDF-1.4 a file";
const GONE = sha("not on disk");

async function v2(tables: Record<string, Array<Record<string, unknown>>>) {
  const root = mkdtempSync(join(tmpdir(), "v2-"));
  const db = join(root, "lancedb");
  const files = join(root, "blobs");
  mkdirSync(db);
  const at = join(files, sha(FILE).slice(0, 2), sha(FILE).slice(2, 4));
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, sha(FILE)), FILE);
  const c = await connect(db);
  for (const [name, rows] of Object.entries(tables)) await c.createTable(name, rows);
  c.close();
  return { root, db, files, out: join(root, "out") };
}
const small = {
  loads: [{ id: "l1", load_number: "1001", version: 3, embedding: [0.5, 0.25] }],
  drivers: [{ id: "d1", name: "Rosa", pin_hash: "SECRET", token_version: 4 }],
  driver_credentials: [{ id: "c1", hash: "SECRET" }],
  dispatchers: [{ id: "u1", name: "Olive", password_hash: "SECRET" }],
  weather: [{ id: "w1" }],
  blobs: [
    { id: "b1", checksum: sha(FILE) },
    { id: "b2", checksum: GONE },
  ],
};
// Every file under a folder and what it holds.
const snapshot = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => join(f.parentPath, f.name))
    .sort()
    .map((f) => [f, sha(readFileSync(f))]);

test("exports the records and files, without secrets, and leaves v2 as it was", async () => {
  const at = await v2(small);
  const before = [snapshot(at.db), snapshot(at.files)];
  const m = await exportV2({ db: at.db, out: at.out, files: at.files, copyFiles: true });
  assert.deepEqual([snapshot(at.db), snapshot(at.files)], before);

  assert.deepEqual(Object.keys(m.tables).sort(), ["blobs", "drivers", "fleet_users", "loads"]);
  assert.deepEqual(m.unknownTables, ["weather"]);
  assert.deepEqual(m.files, { copied: 1, missing: [GONE] });
  const loads = readFileSync(join(at.out, "loads.ndjson"), "utf8");
  assert.deepEqual(JSON.parse(loads), { id: "l1", load_number: "1001", version: 3 });
  assert.equal(m.tables.loads?.sha256, sha(loads));
  for (const [file] of snapshot(at.out)) {
    assert.ok(!readFileSync(file as string, "utf8").includes("SECRET"), file as string);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(at.out, "manifest.json"), "utf8")), m);
});

test("refuses a folder that is not v2's, and makes nothing there", async () => {
  const root = mkdtempSync(join(tmpdir(), "v2-"));
  const none = join(root, "nothing");
  await assert.rejects(exportV2({ db: none, out: join(root, "o"), copyFiles: false }), ExportError);
  mkdirSync(none);
  await assert.rejects(exportV2({ db: none, out: join(root, "o"), copyFiles: false }), /no v2 tables/);
  assert.deepEqual(readdirSync(root), ["nothing"]);
  assert.deepEqual(readdirSync(none), []);
  const other = await v2({ weather: small.weather });
  await assert.rejects(exportV2({ db: other.db, out: other.out, copyFiles: false }), /no loads table/);
});

test("never writes inside v2's folders or over something else", async () => {
  const at = await v2(small);
  await assert.rejects(exportV2({ db: at.db, out: join(at.db, "x"), copyFiles: false }), /outside/);
  await assert.rejects(exportV2({ db: at.db, out: at.root, copyFiles: false }), /not empty/);
});
