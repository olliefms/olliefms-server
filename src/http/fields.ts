import { z } from "@hono/zod-openapi";
import { MAX_ARRIVAL_GRACE } from "../db/schema/index.js";

// Field shapes the domain routes share.

// Control characters, a NUL among them (Postgres text cannot hold one), and
// halves of a surrogate pair (jsonb cannot).
const CONTROL = /[\p{Cc}\p{Cs}]/u;
// Multi-line text keeps tabs and line breaks.
const CONTROL_BUT_BREAKS = /[^\P{Cc}\t\n\r]|\p{Cs}/u;

// One line of text, trimmed, with no control characters.
export const singleLine = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !CONTROL.test(s), "must not contain control characters");

// Free text, trimmed. Tabs and line breaks are kept; an empty value is null.
export const multiLine = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => !CONTROL_BUT_BREAKS.test(s), "must not contain control characters")
    .transform((s) => (s.trim() === "" ? null : s.trim()));

export function isTimeZone(name: string): boolean {
  if (name === "" || CONTROL.test(name)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

export const timeZone = z
  .string()
  .max(64)
  .refine(isTimeZone, "must be an IANA time zone name, such as America/Chicago")
  .openapi({ description: "An IANA time zone name, such as America/Chicago", example: "America/Chicago" });

export const problemResponse = (description: string) => ({
  description,
  content: {
    "application/problem+json": {
      schema: z.object({
        type: z.string(),
        title: z.string(),
        status: z.number().int(),
        detail: z.string().optional(),
      }),
    },
  },
});

// How long after an appointment a truck may come and not be late.
export const arrivalGrace = z.number().int().min(0).max(MAX_ARRIVAL_GRACE).nullable();

// list filter: archived records are left out unless asked for.
export const archivedFilter = z
  .enum(["false", "true", "any"])
  .default("false")
  .openapi({ description: "false (the default): active only; true: archived only; any: both" });

// A Postgres error code, wherever drizzle wrapped it.
export function pgErrorOf(err: unknown): { code?: string; constraint?: string } {
  for (let e: unknown = err; e && typeof e === "object"; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      const constraint = (e as { constraint?: unknown }).constraint;
      return { code, ...(typeof constraint === "string" ? { constraint } : {}) };
    }
  }
  return {};
}

export const UNIQUE_VIOLATION = "23505";
// Stopped by statement_timeout, or by the database's administrator.
export const QUERY_CANCELED = "57014";
export const FOREIGN_KEY_VIOLATION = "23503";
