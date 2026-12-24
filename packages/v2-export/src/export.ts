import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { type Connection, connect, type Table } from "@lancedb/lancedb";
import { ExportError } from "./errors.ts";
import { hashOf } from "./hash.ts";

// Reads v2's LanceDB tables and writes one <table>.ndjson each, plus
// manifest.json, written last: a folder without one is an unfinished export.
// Rows are written as v2 stored them; src/v2import in the server gives them
// meaning. Only reads: no table is created, changed, optimized or cleaned up.

export const FORMAT = "olliefms-v2-export";
export const FORMAT_VERSION = 1;

// Table: the names it has had, newest first. Older installs said "dispatcher"
// where v2.10 says "fleet user".
const TABLES: Record<string, string[]> = {
  terminals: ["terminals"],
  facilities: ["facilities"],
  fleet_users: ["fleet_users", "dispatchers"],
  drivers: ["drivers"],
  trucks: ["trucks"],
  trailers: ["trailers"],
  loads: ["loads"],
  trips: ["trips"],
  maintenance: ["maintenance"],
  expenses: ["expenses"],
  blobs: ["blobs"],
  events: ["events"],
};
// An install missing one of these is not a v2 data folder.
const REQUIRED = ["loads", "drivers"];
// Hold only credentials, so they are never opened.
const SECRET_TABLES =
  /^(fleet_user|dispatcher)_(credentials|api_keys)$|^driver_(passkey_)?credentials$|^(refresh_tokens|oauth_clients|authorization_codes)$/;
// Never written, whatever table they turn up in.
const SECRET_COLUMNS = /(^|_)(hash|secret|password|token|token_version|public_key)$/;

export { ExportError };

export type ExportOptions = { db: string; out: string; files?: string | undefined; copyFiles: boolean };
export type Manifest = {
  format: typeof FORMAT;
  version: number;
  exportedAt: string;
  tables: Record<string, { file: string; rows: number; sha256: string; columns: string[] }>;
  // Tables v2 has that this tool does not know: named, so nothing is lost silently.
  unknownTables: string[];
  files: { copied: number; missing: string[] } | null;
};

const isDir = async (path: string) => (await stat(path).catch(() => null))?.isDirectory() ?? false;
const inside = (parent: string, child: string) => {
  const r = relative(parent, child);
  return r === "" || (!r.startsWith("..") && resolve(parent, r) === child);
};

function plain(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  return value ?? null;
}

async function dump(table: Table, file: string) {
  const fields = (await table.schema()).fields.filter(
    // An embedding is worked out from the record and means nothing to v3.
    (f) => !SECRET_COLUMNS.test(f.name) && !/list/i.test(String(f.type)),
  );
  const columns = fields.map((f) => f.name);
  const version = await table.version();
  const expected = await table.countRows();
  const hash = createHash("sha256");
  const out = await open(file, "wx", 0o600);
  const ids: string[] = [];
  let rows = 0;
  try {
    for await (const batch of table.query().select(columns)) {
      let text = "";
      for (const row of batch) {
        const record = Object.fromEntries(columns.map((c) => [c, plain(row[c])]));
        if (table.name === "blobs" && typeof record.checksum === "string") ids.push(record.checksum);
        text += `${JSON.stringify(record)}\n`;
        rows += 1;
      }
      hash.update(text);
      await out.writeFile(text);
    }
  } finally {
    await out.close();
  }
  if (rows !== expected) {
    throw new ExportError(`${table.name}: read ${rows} rows of ${expected}. Stop v2 and run this again.`);
  }
  return { rows, columns, version, sha256: hash.digest("hex"), checksums: ids };
}

async function copyFiles(from: string, to: string, checksums: string[]) {
  const missing: string[] = [];
  let copied = 0;
  for (const sha of new Set(checksums)) {
    if (!/^[0-9a-f]{64}$/.test(sha)) {
      missing.push(sha);
      continue;
    }
    const at = join(sha.slice(0, 2), sha.slice(2, 4), sha);
    if (!(await stat(join(from, at)).catch(() => null))?.isFile()) {
      missing.push(sha);
      continue;
    }
    // Cut short or damaged in v2: v3 would refuse it, so it counts as missing.
    if ((await hashOf(join(from, at))) !== sha) {
      missing.push(sha);
      continue;
    }
    await mkdir(dirname(join(to, at)), { recursive: true });
    await copyFile(join(from, at), join(to, at), constants.COPYFILE_EXCL);
    copied += 1;
  }
  return { copied, missing };
}

export async function exportV2(options: ExportOptions): Promise<Manifest> {
  const db = resolve(options.db);
  const out = resolve(options.out);
  const files = options.files === undefined ? undefined : resolve(options.files);
  // Checked before connecting, which would create a folder that is not there.
  if (!(await isDir(db))) throw new ExportError(`there is no folder ${db}`);
  if (files && !(await isDir(files))) throw new ExportError(`there is no folder ${files}`);
  if (options.copyFiles && !files) throw new ExportError("--copy-files needs --files");
  if (inside(db, out) || (files && inside(files, out))) {
    throw new ExportError("--out must be outside v2's own folders");
  }
  if (!(await readdir(db)).some((name) => name.endsWith(".lance"))) {
    throw new ExportError(`${db} holds no v2 tables (expected folders named like loads.lance)`);
  }
  if (await isDir(out)) {
    if ((await readdir(out)).length) throw new ExportError(`${out} is not empty`);
  }
  const connection = await connect(db);
  const names: string[] = [];
  for (let last: string | undefined; ; ) {
    const page = await connection.tableNames({ limit: 100, ...(last ? { startAfter: last } : {}) });
    names.push(...page);
    if (page.length < 100) break;
    last = page.at(-1);
  }
  for (const need of REQUIRED) {
    if (!names.includes(need)) throw new ExportError(`${db} has no ${need} table: is it a v2 data folder?`);
  }
  await mkdir(out, { recursive: true, mode: 0o700 });

  try {
    return await writeExport(connection, names, out, files, options.copyFiles);
  } catch (err) {
    // The folder was empty before: only what this run wrote is taken away.
    for (const name of await readdir(out)) await rm(join(out, name), { recursive: true, force: true });
    throw err;
  }
}

async function writeExport(
  connection: Connection,
  names: string[],
  out: string,
  files: string | undefined,
  withFiles: boolean,
): Promise<Manifest> {
  const manifest: Manifest = {
    format: FORMAT,
    version: FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    tables: {},
    unknownTables: names.filter((n) => !SECRET_TABLES.test(n) && !Object.values(TABLES).flat().includes(n)),
    files: null,
  };
  const opened: Array<{ name: string; version: number }> = [];
  let checksums: string[] = [];
  for (const [name, aliases] of Object.entries(TABLES)) {
    const present = aliases.filter((a) => names.includes(a));
    if (present.length > 1) {
      throw new ExportError(
        `both ${present.join(" and ")} exist: v2 stopped part way through an upgrade. Start v2 once, stop it, and run this again.`,
      );
    }
    const [actual] = present;
    if (!actual) continue;
    const table = await connection.openTable(actual);
    const file = `${name}.ndjson`;
    const done = await dump(table, join(out, file));
    if (name === "blobs") checksums = done.checksums;
    opened.push({ name: actual, version: done.version });
    manifest.tables[name] = { file, rows: done.rows, sha256: done.sha256, columns: done.columns };
    table.close();
  }
  // The tables are read one after another, so they agree with each other only
  // if none changed meanwhile.
  for (const { name, version } of opened) {
    const table = await connection.openTable(name);
    if ((await table.version()) !== version) {
      throw new ExportError(`v2 changed ${name} during the export. Stop v2 and run this again.`);
    }
    table.close();
  }
  if (withFiles && files) manifest.files = await copyFiles(files, join(out, "files"), checksums);
  await writeFile(join(out, "manifest.json.tmp"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  await rename(join(out, "manifest.json.tmp"), join(out, "manifest.json"));
  return manifest;
}
