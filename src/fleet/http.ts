import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { assertStillHolds, currentAuthority } from "../core/auth/authority.js";
import { type PrincipalEnv, type SignedIn, signInRequired } from "../core/auth/principal.js";
import type { Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { problemResponse } from "../http/fields.js";
import { payloadTooLargeResponse } from "../http/problemResponses.js";
import { UUID_RE } from "../ids.js";

// What the driver and asset routes share (src/drivers/routes.ts,
// src/assets/routes.ts).

export const IDEMPOTENT = "Accepts Idempotency-Key.";

export const keyResponses = {
  413: payloadTooLargeResponse("1 MiB"),
  422: problemResponse("The Idempotency-Key was used for another request (idempotency-mismatch)"),
};

// Optional free text on one line: trimmed, and an empty value is null.
export const optionalLine = (max: number) =>
  z
    .string()
    .max(max)
    .refine((v) => !/[\p{Cc}\p{Cs}]/u.test(v), "must not contain control characters")
    .transform((v) => (v.trim() === "" ? null : v.trim()))
    .nullable();

// A record's id in its one spelling.
export const idField = z
  .string()
  .regex(UUID_RE, "must be a uuid")
  .transform((id) => id.toLowerCase());

// A US state, Canadian province or Mexican state code, stored uppercase.
export const regionCode = z
  .string()
  .regex(/^[A-Za-z]{2,3}$/, "must be a two- or three-letter state or province code")
  .transform((v) => v.toUpperCase())
  .nullable()
  .openapi({ description: "A state or province code, such as TN; stored uppercase", example: "TN" });

export const caller = (c: Context<PrincipalEnv>): SignedIn => {
  const p = c.get("principal");
  if (p.kind === "anonymous") throw signInRequired(c);
  return p;
};

// The caller's authority now, judged first in the write's transaction: in
// built-in mode its scopes cut down to its account's entitlement, so a caller
// disabled or demoted since its token was minted is refused at once.
export const authorityFor = (deps: AppDeps, c: Context<PrincipalEnv>, p: SignedIn, scope: Scope) => ({
  config: { isolationLevel: "read committed" } as const,
  current: async (tx: Tx) => {
    const current = await currentAuthority(tx, deps.builtin, p);
    assertStillHolds(current, scope, c.get("scopePrefix"));
    return current;
  },
});

// The id in its one spelling, or null when it cannot be a record's.
export const idOf = (given: string) => (UUID_RE.test(given) ? given.toLowerCase() : null);
