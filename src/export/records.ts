import type pg from "pg";
import { EXPORTED, type ExportedTable } from "./catalog.js";
import { CSV_START, csvLine } from "./csv.js";
import type { StreamEntry } from "./zip.js";

// Every record of the company as files: a spreadsheet and a data file per
// table, a README and a manifest. Read on one connection, in one snapshot, so
// the tables agree with each other however long the download takes.

const FETCH = 1000;
// More rows than a spreadsheet opens go on in another file, and so does a file
// long before a ZIP entry's 4 GB.
const FILE_ROWS = 1_000_000;
const FILE_CHARS = 1_000_000_000;

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;

export type RecordsLimits = { fetch: number; rows: number };

// value: what is read, when not the column itself.
type Column = { name: string; key: boolean; value?: string | undefined };

// The table's columns that are exported, those of its key marked.
async function columnsOf(client: pg.PoolClient, table: string, def: ExportedTable): Promise<Column[]> {
  const { rows } = await client.query<{ name: string; type: string; key: boolean }>(
    `select a.attname as name, format_type(a.atttypid, null) as type,
       coalesce(a.attnum = any(i.indkey), false) as key
     from pg_attribute a
     left join pg_index i on i.indrelid = a.attrelid and i.indisprimary
     where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped
     order by a.attnum`,
    [`public.${ident(table)}`],
  );
  return rows
    .filter((c) => c.name !== "tenant_id" && c.type !== "bytea" && !def.omit?.includes(c.name))
    .filter((c) => !def.only || def.only.includes(c.name))
    .map(({ name, key }) => ({ name, key, value: def.replace?.[name] }));
}

type Format = "csv" | "jsonl";

// The query of one table. The tenant is named besides row-level security,
// which a database role that skips it would not apply.
function queryOf(table: string, columns: readonly Column[], format: Format, only?: string): string {
  const def = EXPORTED[table];
  const where = [def?.where, only].map((w) => (w ? ` and (${w})` : "")).join("");
  const values = columns.map((c) => c.value ?? `t.${ident(c.name)}`);
  const keys = columns.filter((c) => c.key).map((c) => `t.${ident(c.name)}`);
  const from = `from public.${ident(table)} t where t.tenant_id = ollie_current_tenant()${where}`;
  const order = keys.length ? `order by ${keys.join(", ")}` : "";
  return format === "csv"
    ? `select ${values.map((v) => `(${v})::text`).join(", ")} ${from} ${order}`
    : `select row_to_json(r)::text from (select ${columns.map((c, i) => `${values[i]} as ${ident(c.name)}`).join(", ")} ${from} ${order}) r`;
}

const FOLDER: Record<Format, string> = { csv: "spreadsheets", jsonl: "data" };

async function* tableFiles(
  client: pg.PoolClient,
  table: string,
  columns: readonly Column[],
  format: Format,
  limits: RecordsLimits,
  counted: (rows: number) => void,
  only?: string,
): AsyncGenerator<StreamEntry> {
  await client.query(`declare export_rows no scroll cursor for ${queryOf(table, columns, format, only)}`);
  const fetch = async () =>
    (
      await client.query<(string | null)[]>({
        text: `fetch ${limits.fetch} from export_rows`,
        rowMode: "array",
      })
    ).rows;
  let batch = await fetch();
  for (let part = 1; batch.length; part++) {
    const text = async function* () {
      if (format === "csv") yield CSV_START + csvLine(columns.map((c) => c.name));
      let rows = 0;
      let chars = 0;
      while (batch.length && rows < limits.rows && chars < FILE_CHARS) {
        const lines =
          format === "csv" ? batch.map(csvLine).join("") : batch.map((r) => `${r[0] ?? ""}\n`).join("");
        rows += batch.length;
        chars += lines.length;
        counted(batch.length);
        yield lines;
        batch = await fetch();
      }
    };
    yield { name: `${FOLDER[format]}/${table}${part > 1 ? `-${part}` : ""}.${format}`, text: text() };
  }
  await client.query("close export_rows");
}

async function* one(text: string): AsyncGenerator<string> {
  yield text;
}

export type RecordsInfo = {
  company: string;
  version: string;
  at: Date;
  modules: readonly string[];
  // Modules the company isn't told of (modulesHere, src/modules/host.ts): their rows are left out.
  hidden?: readonly string[];
};

const readme = (
  info: RecordsInfo,
) => `${info.company}: every record, exported from OllieFMS on ${info.at.toISOString()}

spreadsheets/  One file per kind of record, to open in Excel or Google Sheets.
data/          The same records with every value exact, one JSON object per line,
               for a program or for another system to import.
manifest.json  How many records each file should hold.

The files of your documents (PODs, receipts, licences, invoice PDFs) download
separately. Each of those archives has an index that says which record a file
belongs to; document_page names each file by its sha256.

Records name each other by id: a trip's truck_id is the id of a row in truck.
Times are in UTC. In spreadsheets/, a cell that a spreadsheet would run as a
formula has a ' in front of it.

Not here: passwords, passkeys, keys and secret links; all but the host of a
webhook's address; the words of emails sent (their links open things); the email
server's settings; and working data the server makes again by itself.
${info.modules.length ? `What these add-on modules keep for themselves is not here either: ${info.modules.join(", ")}.\n` : ""}
These files hold pay, licence numbers and medical card dates. Keep them safe.

What each file is
${Object.entries(EXPORTED)
  .map(([table, { about }]) => `  ${table.padEnd(32)}${about}`)
  .join("\n")}
`;

// client is in the snapshot's transaction, as the company.
export async function* recordFiles(
  client: pg.PoolClient,
  info: RecordsInfo,
  limits: RecordsLimits = { fetch: FETCH, rows: FILE_ROWS },
): AsyncGenerator<StreamEntry> {
  yield { name: "README.txt", text: one(readme(info).replaceAll("\n", "\r\n")) };
  const records: Record<string, number> = {};
  // A module's name is lowercase letters, digits and _ (src/modules/manifest.ts).
  const shown = info.hidden?.map((name) => `t.name <> '${name}'`).join(" and ");
  for (const [table, def] of Object.entries(EXPORTED)) {
    const columns = await columnsOf(client, table, def);
    const only = table === "module_state" ? shown : undefined;
    records[table] = 0;
    const count = (n: number) => {
      records[table] = (records[table] ?? 0) + n;
    };
    yield* tableFiles(client, table, columns, "csv", limits, count, only);
    if (records[table]) yield* tableFiles(client, table, columns, "jsonl", limits, () => {}, only);
  }
  // Changes the books don't have yet: see src/export/routes.ts.
  const { rows: books } = await client.query<{ waiting: number; failed: number }>(
    `select count(*) filter (where failed_at is null)::int as waiting,
       count(*) filter (where failed_at is not null)::int as failed
     from ledger_dirty where tenant_id = ollie_current_tenant()`,
  );
  const manifest = {
    company: info.company,
    exportedAt: info.at.toISOString(),
    server: info.version,
    records,
    notInTheBooksYet: books[0],
    omittedColumns: Object.fromEntries(
      Object.entries(EXPORTED).flatMap(([table, { omit }]) => (omit ? [[table, omit]] : [])),
    ),
    modulesNotIncluded: info.modules,
  };
  yield { name: "manifest.json", text: one(`${JSON.stringify(manifest, null, 2)}\n`) };
}
