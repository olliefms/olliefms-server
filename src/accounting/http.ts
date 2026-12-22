import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { fleetToday } from "../fleet/common.js";
import { authorityFor, caller, keyResponses } from "../fleet/http.js";
import { problemResponse } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { booksNotOpen } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { type BookRow, drain, findBook, pendingCounts } from "./post.js";

// What the routes of the books and of payables share.

export const day = z.iso
  .date()
  .refine((v) => v >= "2000-01-01" && v <= "2199-12-31", "must be from 2000 to 2199");
export const twoPlaces = (n: number) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
export const amount = z.number().min(0.01).max(999_999_999).refine(twoPlaces, "at most two decimal places");
export const money = z.number();
export const instant = z.string().datetime();
export const notPosted = z
  .number()
  .int()
  .openapi({
    description:
      "Changed records this answer leaves out: waiting after a large import, or not possible to post. " +
      "GET /v1/accounting/books says which",
  });
export const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
export const READ = SCOPE.accountingRead;
export const WRITE = SCOPE.accountingWrite;
export const route = <R extends Omit<Parameters<typeof createRoute>[0], "middleware" | "tags">>(
  r: R,
  scope: Scope,
) =>
  classifyRoute(createRoute({ tags: ["accounting"], ...r, middleware: [requireScope(scope)] }), {
    kind: "scoped",
    scopes: [scope],
  });
export const NOT_OPEN = "The books are not open (books-not-open)";
export const notOpen = problemResponse(NOT_OPEN);
export const state = (what: string) => problemResponse(`${NOT_OPEN}, or ${what} (accounting-state)`);
export const badRequest = problemResponse("A field is invalid (validation)");
export const missing = (what: string) => problemResponse(`No such ${what} (not-found)`);
export const badLink = {
  ...keyResponses,
  422: problemResponse(
    "An account or record that does not exist or is archived (link-unavailable), or the Idempotency-Key was used " +
      "for another request (idempotency-mismatch)",
  ),
};

export function bookTools(deps: AppDeps) {
  const { db } = deps;
  const run = async <T>(
    c: Context<PrincipalEnv>,
    status: 200 | 201,
    fn: (tx: Tx, current: SignedIn) => Promise<T>,
    scope: Scope = SCOPE.accountingWrite,
  ): Promise<T> => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, scope);
    const { body } = await replayOrRun(
      db,
      c.req.header("idempotency-key"),
      p,
      c.req.method,
      c.req.path,
      async (tx, current) => ({ status, body: await fn(tx, current) }),
      authority.config,
      authority.current,
    );
    deps.jobs?.wake();
    return body as T;
  };
  // The books, once what is waiting is posted. A first posting too long for
  // one request goes on in the background; `posting` says so.
  const current = async (): Promise<BookRow> => {
    const book = await findBook(db);
    if (!book) throw booksNotOpen();
    await drain(db, 10);
    return (await findBook(db)) ?? book;
  };
  // A report reads the books at one moment, however many queries it takes.
  const reading = <T extends object>(fn: (tx: Tx) => Promise<T>): Promise<T & { notPosted: number }> =>
    db.transaction(
      async (tx) => {
        const { waiting, failed } = await pendingCounts(tx);
        return { notPosted: waiting + failed, ...(await fn(tx)) };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  const today = () => fleetToday(db, new Date());
  return { run, current, reading, today };
}
