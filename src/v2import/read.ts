import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { refused, usage } from "../cli/errors.js";

// Reads the folder packages/v2-export wrote. Older v2 installs lack some
// columns and tables; a missing one reads as empty, never as an error.

export const V2_TABLES = [
  "terminals",
  "facilities",
  "fleet_users",
  "drivers",
  "trucks",
  "trailers",
  "loads",
  "trips",
  "maintenance",
  "expenses",
  "blobs",
  "events",
] as const;
export type V2Table = (typeof V2_TABLES)[number];
export type Raw = Record<string, unknown>;
export type V2Export = {
  tables: Record<V2Table, Raw[]>;
  unknownTables: string[];
  exportedAt: string;
  // The folder holding v2's files, when the export carries them.
  files: string | null;
};

type ManifestTable = { file: string; rows: number; sha256: string };

const broken = (why: string) =>
  refused("bad_export", `${why}; run olliefms-v2-export again and import what it writes`);

export async function readExport(dir: string): Promise<V2Export> {
  let manifest: {
    format?: string;
    version?: number;
    exportedAt?: string;
    tables?: Record<string, ManifestTable>;
    unknownTables?: string[];
    files?: unknown;
  };
  try {
    manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  } catch {
    throw usage(`${dir} is not a finished v2 export: it has no readable manifest.json`);
  }
  if (manifest.format !== "olliefms-v2-export" || manifest.version !== 1) {
    throw usage("this folder is not a v2 export this version can read");
  }
  const tables = Object.fromEntries(V2_TABLES.map((t) => [t, [] as Raw[]])) as Record<V2Table, Raw[]>;
  for (const name of V2_TABLES) {
    const entry = manifest.tables?.[name];
    if (!entry) continue;
    const bytes = await readFile(join(dir, basename(entry.file))).catch(() => null);
    if (!bytes) throw broken(`the export's ${name} file is missing`);
    if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) {
      throw broken(`the export's ${name} file is not as it was written`);
    }
    const rows = bytes
      .toString("utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => {
        // Postgres keeps no NUL characters; text read out of scanned files can hold some.
        return JSON.parse(
          line,
          line.includes("\\u0000")
            ? (_, v) => (typeof v === "string" ? v.replaceAll("\0", "") : v)
            : undefined,
        ) as Raw;
      });
    if (rows.length !== entry.rows) throw broken(`the export's ${name} file is incomplete`);
    const seen = new Set<string>();
    for (const row of rows) {
      if (typeof row.id !== "string") throw broken(`a record in ${name} has no id`);
      if (seen.has(row.id)) throw broken(`${name} holds the id ${row.id} twice`);
      seen.add(row.id);
    }
    tables[name] = rows;
  }
  const files = manifest.files ? join(dir, "files") : null;
  return {
    tables,
    unknownTables: manifest.unknownTables ?? [],
    exportedAt: manifest.exportedAt ?? "",
    files: files && (await stat(files).catch(() => null))?.isDirectory() ? files : null,
  };
}

// ---- reading one field ----

export function str(v: unknown): string | null {
  if (typeof v !== "string") return null;
  // Postgres text cannot hold a NUL.
  const s = v.replaceAll("\u0000", "").trim();
  return s === "" ? null : s;
}
// For names and numbers shown on one line.
export const line = (v: unknown): string | null => str(v)?.replace(/\s+/g, " ") ?? null;
export const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

// A column v2 stored as JSON text. Unreadable JSON is an empty list to the
// mapping, and the caller reports it.
export function jsonList<T = Raw>(v: unknown): T[] {
  if (Array.isArray(v)) return v as T[];
  if (typeof v !== "string" || v === "") return [];
  try {
    const parsed = JSON.parse(v);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
export function badJson(v: unknown): boolean {
  if (typeof v !== "string" || v === "" || v === "null") return false;
  try {
    JSON.parse(v);
    return false;
  } catch {
    return true;
  }
}
export function jsonObject(v: unknown): Raw | null {
  if (v !== null && typeof v === "object" && !Array.isArray(v)) return v as Raw;
  if (typeof v !== "string") return null;
  try {
    const parsed = JSON.parse(v);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function when(v: unknown): Date | null {
  const s = str(v);
  if (!s) return null;
  // v2 wrote nanoseconds; Date reads milliseconds.
  const at = new Date(s.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isNaN(at.getTime()) ? null : at;
}

// A calendar day: YYYY-MM-DD at the start of the text, and a real date.
export function day(v: unknown): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(str(v) ?? "");
  if (!m?.[1]) return null;
  const at = new Date(`${m[1]}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(m[1]) && at.getUTCFullYear() >= 1900
    ? m[1]
    : null;
}
