import { z } from "@hono/zod-openapi";
import { asc, desc, gt, lt, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { UUID_RE } from "../ids.js";
import { decodeOrderedCursor, type ListOrder } from "./listFilters.js";
import { decodeCursor, decodeIdCursor, pageSchema } from "./pagination.js";
import { Problem } from "./problems.js";

// Lists sorted by a field a person picked, as by a click on a column's
// heading (docs/design/list-sorting.md): sort=unitNumber, or sort=-unitNumber
// for the other way round. A record without a value comes last either way, and
// equal ones go by age, so the order is always whole and a cursor can hold a
// place in it.

// One thing to compare. Text or a number only: what a cursor carries back is
// then checked here, and never reaches the database as a bad date.
type SortKey = { kind: "text" | "number"; by: SQL };
export type SortFields<F extends string> = Record<F, SortKey[]>;

// Text as a person sorts it: no difference between capitals and small letters,
// and 9 before 10. Every run of digits is padded to 20, and a longer one
// cut to its last 20.
export const naturally = (text: SQLWrapper): SortKey => ({
  kind: "text",
  by: sql`regexp_replace(regexp_replace(lower(${text}), '(\\d+)', '00000000000000000000\\1', 'g'), '\\d*(\\d{20})', '\\1', 'g')`,
});
export const byDay = (day: SQLWrapper): SortKey => ({
  kind: "number",
  by: sql`(${day} - date '2000-01-01')`,
});
export const byInstant = (at: SQLWrapper): SortKey => ({
  kind: "number",
  by: sql`extract(epoch from ${at})`,
});
export const byAmount = (amount: SQLWrapper): SortKey => ({ kind: "number", by: sql`${amount}` });

export const sortParam = <const F extends readonly [string, ...string[]]>(fields: F) =>
  z
    .enum(fields.flatMap((f) => [f, `-${f}`]) as [F[number] | `-${F[number]}`])
    .optional()
    .openapi({
      description:
        "Sort by this field, with - in front the other way round. Records without a value come last, equal ones " +
        "oldest first, and numbers in text count as numbers (9 before 10). The answer repeats it. A cursor goes " +
        "on in the order it came from.",
    });
export const sortedPageSchema = <T extends z.ZodTypeAny>(item: T) =>
  pageSchema(item).extend({
    sort: z.string().optional().openapi({ description: "The sort asked for, when one was" }),
  });

// Where a page starts: after a record in order of age, or after one in a sort.
export type Sort = { name: string; from?: { id: string; key: Array<string | null> } | undefined };
export type Place = { after?: string | undefined; order?: ListOrder | undefined; sort?: Sort | undefined };

const sortedCursor = z.object({
  id: z.string().regex(UUID_RE),
  sort: z.string(),
  key: z.array(z.string().max(10_000).nullable()).max(4),
});

export function placeOf(q: {
  cursor?: string | undefined;
  sort?: string | undefined;
  order?: ListOrder;
}): Place {
  const { order } = q;
  if (!q.sort) {
    if (!q.cursor) return { order };
    return { order, after: order ? decodeOrderedCursor(q.cursor, order) : decodeIdCursor(q.cursor).id };
  }
  if (!q.cursor) return { sort: { name: q.sort } };
  const parsed = sortedCursor.safeParse(decodeCursor(q.cursor));
  if (!parsed.success || parsed.data.sort !== q.sort) {
    throw badCursor("The cursor is not from this list sorted this way");
  }
  return { sort: { name: q.sort, from: parsed.data } };
}

const badCursor = (detail: string) => new Problem(400, "invalid-cursor", "Invalid Cursor", detail);

// What a store's query needs for a place: the condition for what comes after
// it, the order, and each row's key for the next cursor.
export function sorting<F extends string>(
  id: SQLWrapper,
  fields: SortFields<F>,
  q: Place,
): { after: SQL | undefined; by: SQL[]; key: SQL<Array<string | null> | null> } {
  if (!q.sort) {
    const newest = q.order === "newest";
    return {
      after: q.after ? (newest ? lt : gt)(id as never, q.after) : undefined,
      by: [newest ? desc(id) : asc(id)],
      key: sql`null`,
    };
  }
  const { name, from } = q.sort;
  const down = name.startsWith("-");
  const keys = fields[(down ? name.slice(1) : name) as F];
  return {
    after: from && afterKey(id, keys, down, from),
    by: [...keys.map((k) => (down ? sql`${k.by} desc nulls last` : sql`${k.by} asc nulls last`)), asc(id)],
    key: sql`json_build_array(${sql.join(
      keys.map((k) => sql`(${k.by})::text`),
      sql`, `,
    )})`,
  };
}

const NUMBER = /^-?\d{1,25}(\.\d{1,20})?$/;

function afterKey(id: SQLWrapper, keys: SortKey[], down: boolean, from: NonNullable<Sort["from"]>): SQL {
  if (from.key.length !== keys.length) throw badCursor("The cursor could not be decoded");
  // Later on the first key, or equal on it and later on the next, and so on.
  return keys.reduceRight<SQL>((later, { by, kind }, i) => {
    const value = from.key[i] ?? null;
    if (value === null) return sql`(${by} is null and ${later})`;
    if (kind === "number" ? !NUMBER.test(value) : value.includes("\0")) {
      throw badCursor("The cursor could not be decoded");
    }
    const at = kind === "number" ? sql`${value}::numeric` : sql`${value}::text`;
    return sql`(${by} ${down ? sql`<` : sql`>`} ${at} or ${by} is null or (${by} = ${at} and ${later}))`;
  }, sql`${id} > ${from.id}`);
}

// The part of a store's answer that says how its rows were sorted.
export const sortedBy = (q: Place, rows: Array<{ key: Array<string | null> | null }>) =>
  q.sort ? { sort: { name: q.sort.name, keys: rows.map((r) => r.key ?? []) } } : {};
