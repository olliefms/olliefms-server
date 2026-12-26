import { z } from "@hono/zod-openapi";
import { type SQL, sql } from "drizzle-orm";
import { UUID_RE } from "../ids.js";
import { decodeCursor } from "./pagination.js";
import { Problem } from "./problems.js";

// Query parameters the trip and load lists share: several statuses at once, a
// window of time, and newest or oldest first.

// One status or several: status=a,b or status=a&status=b.
export const statusesParam = <const S extends readonly [string, ...string[]]>(values: S) =>
  z
    .preprocess(
      (given) =>
        given === undefined
          ? undefined
          : [given].flat().flatMap((s) => (typeof s === "string" ? s.split(",") : [s])),
      z
        .array(z.enum(values))
        .min(1)
        .transform((list) => [...new Set(list)])
        .optional(),
    )
    .openapi({
      type: "array",
      items: { type: "string", enum: [...values] },
      param: { style: "form", explode: false },
      description: "Only these statuses: one, or several separated by commas (or the parameter repeated)",
    });

// Years 1 to 9999 in UTC, which is what an ISO string gives Postgres as it reads it.
const instant = z
  .string()
  .datetime({ offset: true })
  .refine((s) => {
    const year = new Date(s).getUTCFullYear();
    return year >= 1 && year <= 9999;
  }, "must fall in the years 1 to 9999");

export const windowParams = (what: string) => ({
  from: instant.optional().openapi({
    description: `Only ${what} whose time span reaches this instant or later (RFC 3339, such as 2026-12-22T00:00:00-06:00)`,
    example: "2026-12-22T00:00:00-06:00",
  }),
  to: instant.optional().openapi({
    description: `Only ${what} whose time span starts before this instant, itself not included: for one day, the next midnight`,
    example: "2026-12-23T00:00:00-06:00",
  }),
});

export const windowInOrder = (q: { from?: string | undefined; to?: string | undefined }) =>
  !q.from || !q.to || Date.parse(q.from) < Date.parse(q.to);
export const WINDOW_ORDER = { message: "to is not after from", path: ["to"] };

export type TimeWindow = { from?: Date | undefined; to?: Date | undefined };

export const windowOf = (q: {
  from?: string | undefined;
  to?: string | undefined;
}): TimeWindow | undefined =>
  q.from || q.to
    ? { from: q.from ? new Date(q.from) : undefined, to: q.to ? new Date(q.to) : undefined }
    : undefined;

export const LIST_ORDERS = ["oldest", "newest"] as const;
export type ListOrder = (typeof LIST_ORDERS)[number];

export const orderParam = z.enum(LIST_ORDERS).default("oldest").openapi({
  description:
    "By when each was created: oldest first (the default) or newest first. A cursor goes on in the order it came from.",
});

// The cursor of a list in either order. It names its order when that is not
// the default, so one from a newest-first page can't be read the other way.
const orderOf = z.enum(["newest"]).optional();
const cursorSchema = z.object({
  id: z.string().regex(UUID_RE),
  order: orderOf,
  sort: z.undefined().optional(), // a sorted page's (./sorting.ts) is no place here
});
// For a list by a bigserial id.
const numberCursorSchema = z.object({
  id: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  order: orderOf,
});

export const orderedCursor = (id: string | number, order: ListOrder): Record<string, unknown> =>
  order === "newest" ? { id, order } : { id };

export const decodeOrderedCursor = (s: string, order: ListOrder): string => inOrder(cursorSchema, s, order);
export const decodeOrderedNumberCursor = (s: string, order: ListOrder): number =>
  inOrder(numberCursorSchema, s, order);

function inOrder<Id>(
  schema: z.ZodType<{ id: Id; order?: "newest" | undefined }>,
  s: string,
  order: ListOrder,
): Id {
  const parsed = schema.safeParse(decodeCursor(s));
  if (!parsed.success) {
    throw new Problem(400, "invalid-cursor", "Invalid Cursor", "The cursor could not be decoded");
  }
  if ((parsed.data.order ?? "oldest") !== order) {
    throw new Problem(
      400,
      "invalid-cursor",
      "Invalid Cursor",
      "The cursor is from a list in the other order",
    );
  }
  return parsed.data.id;
}

// A pattern for ilike: the text anywhere, with its own wildcards taken as they are.
export const containing = (text: string) => `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

export const instantSql = (d: Date): SQL => sql`${d.toISOString()}::timestamptz`;

// Whether a window's start is recent enough that finding what could end after
// it, from indexes, beats reading every stop once. It decides only how the
// answer is found, never what it is.
export const worthNarrowing = (from: Date, now: Date) => now.getTime() - from.getTime() < 45 * 86_400_000;
