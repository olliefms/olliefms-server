import { z } from "zod";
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

export function page<T>(rows: T[], limit: number, toCursor: (row: T) => Record<string, unknown>) {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const nextCursor = rows.length > limit && last ? encodeCursor(toCursor(last)) : null;
  return { items, nextCursor };
}
