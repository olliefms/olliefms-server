import { z } from "@hono/zod-openapi";
import { count, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { Tx } from "../db/client.js";
import { UUID_RE } from "../ids.js";
import { Problem } from "./problems.js";

// For a list that can only be read page after page, because what is on it is
// worked out while it is read: no total and no offset.
export const cursorParamsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});

// For every other list. Its store answers a Listed (docs/design/list-pages.md).
export const listParamsSchema = cursorParamsSchema
  .extend({
    offset: z.coerce.number().int().min(0).optional().openapi({
      type: "integer",
      minimum: 0,
      description:
        "Skip this many records of the list, in its own order, to open a page by its number. Not with cursor.",
    }),
    total: z
      .enum(["true", "false"])
      .transform((v) => v === "true")
      .optional()
      .openapi({
        description:
          "true: the answer also has total, how many records match the filters on all pages together",
      }),
  })
  .refine((q) => !q.cursor || q.offset === undefined, {
    message: "give cursor or offset, not both",
    path: ["offset"],
  });

export type Paging = { limit: number; offset?: number | undefined; total?: boolean | undefined };

// One page of a list, one row more than limit when there is more, and how
// many records the whole list has when that was asked.
export type Listed<T> = {
  rows: T[];
  total?: number | undefined;
  // How they were sorted, when a field was asked for (./sorting.ts): each
  // row's place in that order.
  sort?: { name: string; keys: Array<Array<string | null>> } | undefined;
};

export const cursorPageSchema = <T extends z.ZodTypeAny>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

export const totalField = z.number().int().optional().openapi({
  description: "Only with total=true: how many records match the filters, on all pages together",
});

export const pageSchema = <T extends z.ZodTypeAny>(item: T) =>
  cursorPageSchema(item).extend({ total: totalField });

// How many records a list has, when its caller asked: those of from (a table,
// or tables joined) that pass the list's filters. The filters leave the
// cursor out and keep everything that hides a record from the caller.
export async function countOf(
  db: Pick<Tx, "select">,
  q: Paging,
  from: PgTable | SQL,
  filters: SQL | undefined,
): Promise<number | undefined> {
  if (!q.total) return undefined;
  const [row] = await db.select({ n: count() }).from(from).where(filters);
  return row?.n ?? 0;
}

// For a caller who may see nothing on the list.
export const nothingListed = (q: Paging & { sort?: { name: string } | undefined }): Listed<never> => ({
  rows: [],
  total: q.total ? 0 : undefined,
  ...(q.sort ? { sort: { name: q.sort.name, keys: [] } } : {}),
});

export function encodeCursor(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

export function decodeCursor<T = Record<string, unknown>>(s: string): T {
  try {
    return JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as T;
  } catch {
    throw new Problem(400, "invalid-cursor", "Invalid Cursor", "The cursor could not be decoded");
  }
}

// A sorted page's cursor names its sort, and is no place in a list by id.
const idCursorSchema = z.object({ id: z.string().regex(UUID_RE), sort: z.undefined().optional() });

// For a list ordered by a uuid id.
export function decodeIdCursor(s: string): { id: string } {
  const parsed = idCursorSchema.safeParse(decodeCursor(s));
  if (!parsed.success) {
    throw new Problem(400, "invalid-cursor", "Invalid Cursor", "The cursor could not be decoded");
  }
  return parsed.data;
}

export function page<T>(
  { rows, total, sort }: Listed<T>,
  limit: number,
  toCursor: (row: T) => Record<string, unknown>,
) {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const place = last && toCursor(last);
  // A sorted list's cursor is the record's id and its place in the sort.
  const cursor = place && sort ? { id: place.id, sort: sort.name, key: sort.keys[items.length - 1] } : place;
  const nextCursor = rows.length > limit && cursor ? encodeCursor(cursor) : null;
  return {
    items,
    nextCursor,
    ...(total === undefined ? {} : { total }),
    ...(sort ? { sort: sort.name } : {}),
  };
}
