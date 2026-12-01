import { z } from "zod";
import { UUID_RE } from "../ids.js";
import { Problem } from "./problems.js";

export const listParamsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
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

const eventCursorSchema = z.object({
  id: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

export function decodeEventCursor(s: string): { id: number } {
  const parsed = eventCursorSchema.safeParse(decodeCursor(s));
  if (!parsed.success) {
    throw new Problem(400, "invalid-cursor", "Invalid Cursor", "The cursor could not be decoded");
  }
  return parsed.data;
}

const idCursorSchema = z.object({ id: z.string().regex(UUID_RE) });

// For a list ordered by a uuid id.
export function decodeIdCursor(s: string): { id: string } {
  const parsed = idCursorSchema.safeParse(decodeCursor(s));
  if (!parsed.success) {
    throw new Problem(400, "invalid-cursor", "Invalid Cursor", "The cursor could not be decoded");
  }
  return parsed.data;
}

export function page<T>(rows: T[], limit: number, toCursor: (row: T) => Record<string, unknown>) {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const nextCursor = rows.length > limit && last ? encodeCursor(toCursor(last)) : null;
  return { items, nextCursor };
}
