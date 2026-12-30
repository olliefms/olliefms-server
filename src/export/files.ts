import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { documentAccess } from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { uuidv7 } from "../ids.js";
import { CSV_START, csvLine } from "./csv.js";
import type { StreamEntry } from "./zip.js";

// The company's files, in parts a browser can take: the pages of its
// documents, from the blob store, and the PDFs, the logo and the theme's files kept in the
// database. A part is a range of the files in one fixed order, so nothing is
// prepared or stored, and a part that failed is asked for again.

export const PART_BYTES = 250_000_000;
export const PART_FILES = 2_000;

// In the order they are exported.
export const FILE_KINDS = ["page", "invoice", "statement", "schedule", "logo", "theme"] as const;
type FileKind = (typeof FILE_KINDS)[number];
export type FileRef = { kind: FileKind; id: string };

export const refText = (r: FileRef) => `${r.kind}:${r.id}`;
const REF = new RegExp(
  `^(${FILE_KINDS.join("|")}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`,
);
export const FILE_REF = REF;
export function parseRef(text: string): FileRef {
  const m = REF.exec(text);
  if (!m) throw new Error("not a file reference");
  return { kind: m[1] as FileKind, id: m[2] as string };
}

const HERE = sql`ollie_current_tenant()`;

// Every file: its place in the order (n, id) and its size.
const allFiles = sql`(
  select 0 as n, p.id, b.size from document_page p
    join blob b on b.tenant_id = p.tenant_id and b.sha256 = p.sha256
    where p.tenant_id = ${HERE}
  union all select 1, id, octet_length(pdf) from invoice_rendition where tenant_id = ${HERE}
  union all select 2, id, octet_length(pdf) from customer_statement where tenant_id = ${HERE}
  union all select 3, id, octet_length(pdf) from factoring_schedule where tenant_id = ${HERE} and pdf is not null
  union all select 4, tenant_id, octet_length(logo) from tenant_brand where tenant_id = ${HERE} and logo is not null
  union all select 5, id, octet_length(bytes) from tenant_theme_file where tenant_id = ${HERE}
)`;

export type FilePart = { from: FileRef; through: FileRef; files: number; bytes: number };

export async function planParts(
  db: Pick<Db, "execute">,
  limits = { bytes: PART_BYTES, files: PART_FILES },
): Promise<FilePart[]> {
  const { rows } = await db.execute<{ n: number; id: string; size: string }>(
    sql`select n, id, size from ${allFiles} f order by n, id`,
  );
  const parts: FilePart[] = [];
  let part: FilePart | undefined;
  for (const r of rows) {
    const ref = { kind: FILE_KINDS[r.n] as FileKind, id: r.id };
    const size = Number(r.size);
    if (!part || part.files >= limits.files || part.bytes + size > limits.bytes) {
      part = { from: ref, through: ref, files: 0, bytes: 0 };
      parts.push(part);
    }
    part.through = ref;
    part.files++;
    part.bytes += size;
  }
  return parts;
}

type FileRow = {
  n: number;
  id: string;
  size: number;
  made_at: string;
  type: string;
  // What it is about, in words: a load's number, a driver's name.
  about: string | null;
  title: string | null;
  document_id: string | null;
  page: number | null;
  sha256: string | null;
  media_type: string;
  archived: boolean;
};

const within = (n: number, from: FileRef, through: FileRef) =>
  sql`(${n}::int, x.id) >= (${FILE_KINDS.indexOf(from.kind)}::int, ${from.id}::uuid)
    and (${n}::int, x.id) <= (${FILE_KINDS.indexOf(through.kind)}::int, ${through.id}::uuid)`;

const DAY = sql.raw(`'YYYY-MM-DD'`);
const day = (at: ReturnType<typeof sql>) => sql`to_char(${at}, ${DAY})`;

// The files of a part, with what their names and the index say.
export async function filesOf(db: Pick<Db, "execute">, from: FileRef, through: FileRef): Promise<FileRow[]> {
  const { rows } = await db.execute(sql`
    select * from (
      select 0 as n, x.id, b.size, ${day(sql`d.created_at`)} as made_at, d.type, d.title,
        d.id as document_id, x.position as page, x.sha256, b.media_type, d.archived_at is not null as archived,
        (select string_agg(distinct w.words, ', ' order by w.words) from document_link l
          left join load_stop ls on ls.id = l.load_stop_id
          left join trip_stop ts on ts.id = l.trip_stop_id
          left join maintenance_record mr on mr.id = l.maintenance_id
          left join maintenance_defect md on md.id = l.defect_id
          left join compliance_record cr on cr.id = l.compliance_record_id
          left join scale_ticket st on st.id = l.scale_ticket_id
          left join facility_tip ft on ft.id = l.facility_tip_id
          left join carrier_lease cl on cl.id = l.lease_id
          left join expense e on e.id = l.expense_id
          cross join lateral (
            select 'load ' || load_number as words from load
              where id in (l.load_id, ls.load_id, e.load_id)
            union all select 'trip ' || trip_number from trip
              where id in (l.trip_id, ts.trip_id, cr.trip_id, st.trip_id, e.trip_id)
            union all select 'driver ' || name from driver where id in (l.driver_id, cr.driver_id, e.driver_id)
            union all select 'truck ' || unit_number from truck
              where id in (l.truck_id, mr.truck_id, md.truck_id, cr.truck_id, st.truck_id, e.truck_id)
            union all select 'trailer ' || unit_number from trailer
              where id in (l.trailer_id, mr.trailer_id, md.trailer_id, cr.trailer_id, e.trailer_id)
            union all select 'customer ' || name from customer where id in (l.customer_id, cr.carrier_id, cl.carrier_id)
            union all select 'facility ' || name from facility where id = ft.facility_id
          ) w
          where l.document_id = d.id and w.words is not null) as about
      from document_page x
        join document d on d.id = x.document_id
        join blob b on b.tenant_id = x.tenant_id and b.sha256 = x.sha256
      where x.tenant_id = ${HERE} and ${within(0, from, through)}
      union all
      select 1, x.id, octet_length(x.pdf), ${day(sql`x.created_at`)}, 'invoice', null, null, x.version, x.sha256,
        'application/pdf', false, 'invoice ' || i.invoice_number
      from invoice_rendition x join invoice i on i.id = x.invoice_id
      where x.tenant_id = ${HERE} and ${within(1, from, through)}
      union all
      select 2, x.id, octet_length(x.pdf), ${day(sql`x.created_at`)}, 'customer_statement', null, null, null, null,
        'application/pdf', false, 'customer ' || c.name
      from customer_statement x join customer c on c.id = x.customer_id
      where x.tenant_id = ${HERE} and ${within(2, from, through)}
      union all
      select 3, x.id, octet_length(x.pdf), ${day(sql`x.created_at`)}, 'factoring_schedule', null, null, null, null,
        'application/pdf', false, 'schedule ' || x.schedule_number || ', factor ' || f.name
      from factoring_schedule x join factor f on f.id = x.factor_id
      where x.tenant_id = ${HERE} and x.pdf is not null and ${within(3, from, through)}
      union all
      select 4, x.id, octet_length(x.logo), ${day(sql`x.updated_at`)}, 'logo', null, null, null, x.logo_sha256,
        x.logo_media_type, false, null
      from (select b.*, b.tenant_id as id from tenant_brand b) x
      where x.tenant_id = ${HERE} and x.logo is not null and ${within(4, from, through)}
      union all
      select 5, x.id, octet_length(x.bytes), ${day(sql`x.created_at`)}, 'theme', null, null, null, x.sha256,
        x.media_type, false, null
      from tenant_theme_file x
      where x.tenant_id = ${HERE} and ${within(5, from, through)}
    ) f order by n, id`);
  return (rows as FileRow[]).map((r) => ({ ...r, n: Number(r.n), size: Number(r.size) }));
}

// Each page served is noted in the document's access log, as every download is.
export async function noteAccess(tx: Tx, files: readonly FileRow[], principalId: string): Promise<void> {
  const pages = files.flatMap((f) =>
    f.document_id !== null && f.page !== null ? [{ document: f.document_id, page: f.page }] : [],
  );
  for (let i = 0; i < pages.length; i += 1000) {
    await tx.insert(documentAccess).values(
      pages.slice(i, i + 1000).map((p) => ({
        id: uuidv7(),
        documentId: p.document,
        page: p.page,
        principalId,
        via: "export" as const,
      })),
    );
  }
}

const EXTENSION: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/heic": "heic",
  "image/webp": "webp",
  "image/tiff": "tif",
  "font/woff2": "woff2",
};

// Safe in a file name on every system, and never a path.
const safe = (words: string) =>
  words
    .normalize("NFC")
    .replace(/[\p{C}<>:"/\\|?*]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    // By character: half an emoji is no name.
    .replace(/^(.{80}).*$/u, "$1")
    .replace(/[. ]+$/, "");

// pod/2026-12-23 load 1042 9f3ac01d2b44 p1.pdf. The id's random end keeps two
// files apart, in one part or in all of them unpacked together.
export function nameOf(f: FileRow): string {
  const words = safe(f.about ?? f.title ?? "");
  const id = (f.document_id ?? f.id).slice(-12);
  const page = f.page === null ? "" : f.document_id === null ? ` v${f.page}` : ` p${f.page}`;
  const stem = [f.made_at, words, id].filter(Boolean).join(" ");
  return `${f.type}/${stem}${page}.${EXTENSION[f.media_type] ?? "bin"}`;
}

const INDEX_COLUMNS = [
  "file",
  "type",
  "about",
  "title",
  "added_on",
  "page_or_version",
  "archived",
  "document_id",
  "sha256",
  "bytes",
  "missing",
];

async function bytesOf(db: Db, store: BlobStore, f: FileRow): Promise<Uint8Array | null> {
  if (f.n === 0) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await store.get(f.sha256 as string);
      } catch (err) {
        if (attempt === 3) throw err;
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }
  }
  const from = [
    null,
    sql`select pdf as bytes from invoice_rendition where id = ${f.id}`,
    sql`select pdf as bytes from customer_statement where id = ${f.id}`,
    sql`select pdf as bytes from factoring_schedule where id = ${f.id}`,
    sql`select logo as bytes from tenant_brand where tenant_id = ${f.id}`,
    sql`select bytes from tenant_theme_file where id = ${f.id}`,
  ][f.n];
  const { rows } = await db.execute<{ bytes: Buffer | null }>(from as ReturnType<typeof sql>);
  return rows[0]?.bytes ?? null;
}

// The files, one in memory at a time, then the index that says what each is.
// A file the store does not have is in the index as missing, never left out in
// silence; a store that does not answer breaks the download off.
export async function* partFiles(
  db: Db,
  store: BlobStore,
  files: readonly FileRow[],
): AsyncGenerator<StreamEntry> {
  let index = CSV_START + csvLine(INDEX_COLUMNS);
  for (const f of files) {
    const bytes = await bytesOf(db, store, f);
    const name = nameOf(f);
    if (bytes) yield { name, bytes };
    index += csvLine([
      name,
      f.type,
      f.about,
      f.title,
      f.made_at,
      f.page,
      f.archived ? "yes" : "",
      f.document_id,
      f.sha256,
      f.size,
      bytes ? "" : "missing",
    ]);
  }
  const first = files[0];
  if (first) yield { name: `index ${first.id.slice(-12)}.csv`, bytes: Buffer.from(index, "utf8") };
}
