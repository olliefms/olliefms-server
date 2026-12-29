import type { MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import type { PrincipalEnv } from "../core/auth/principal.js";
import { withQueryTimeLimit } from "../db/timeLimit.js";
import { currentTenantId } from "../tenancy/context.js";
import { tooManyRequests } from "./problems.js";

// Keeps one company's long lists from holding every database connection
// (docs/design/list-limits.md): each query of a list has a time limit, and a
// company reads only so many lists at once on a server, the others in turn.

// Takes turns by key: at most `most` at once, the rest first come, first
// served. A wait longer than waitMs gives up.
export function turns(most: number, waitMs: number) {
  const lanes = new Map<string, { running: number; waiting: Array<() => void> }>();
  return async function take(key: string): Promise<(() => void) | undefined> {
    const lane = lanes.get(key) ?? { running: 0, waiting: [] };
    lanes.set(key, lane);
    // Whoever is next takes over the turn, so running stays as it is.
    const leave = () => {
      const next = lane.waiting.shift();
      if (next) next();
      else if (--lane.running === 0) lanes.delete(key);
    };
    if (lane.running < most) {
      lane.running++;
      return leave;
    }
    return new Promise((resolve) => {
      const mine = () => {
        clearTimeout(timer);
        resolve(leave);
      };
      const timer = setTimeout(() => {
        lane.waiting.splice(lane.waiting.indexOf(mine), 1);
        resolve(undefined);
      }, waitMs);
      lane.waiting.push(mine);
    });
  };
}

// How long a list waits for its turn before it is told to come back.
const WAIT_MS = 15_000;
export const DEFAULT_LISTS = { timeoutMs: 10_000, atOnce: 4 };

type Document = { paths?: object };
type Operation = { parameters?: Array<{ name?: string }> };

// The lists are the GET routes that take a cursor, a module's included. The
// document is there only once every route is mounted.
export function listLimits(
  { timeoutMs, atOnce, waitMs = WAIT_MS }: { timeoutMs: number; atOnce: number; waitMs?: number },
  honoPath: (path: string) => string,
) {
  const lists = new Set<string>();
  const take = turns(atOnce, waitMs);
  const guard: MiddlewareHandler<PrincipalEnv> = async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    // The route refuses a caller who is not signed in; they take no turn.
    if (c.get("principal").kind === "anonymous") return next();
    if (!matchedRoutes(c).some((r) => lists.has(r.path))) return next();
    // Many a company's lists end in milliseconds, so waiting is rare.
    const leave = await take(currentTenantId() ?? "");
    if (!leave)
      throw tooManyRequests(
        "Your company is reading many long lists at once. Try again in a few seconds.",
        5,
      );
    try {
      await (timeoutMs ? withQueryTimeLimit(timeoutMs, next) : next());
    } finally {
      leave();
    }
  };
  const learn = (document: Document) => {
    for (const [path, item] of Object.entries(document.paths ?? {})) {
      const get = (item as { get?: Operation }).get;
      if (get?.parameters?.some((p) => p.name === "cursor")) lists.add(honoPath(path));
    }
  };
  return { guard, learn };
}
