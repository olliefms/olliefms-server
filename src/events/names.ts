import { and, desc, eq, getTableColumns, type SQL, sql } from "drizzle-orm";
import type { BuiltinAccounts } from "../core/auth/builtin.js";
import type { Principal } from "../core/auth/principal.js";
import { reachOf } from "../core/auth/reach.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { Db } from "../db/client.js";
import { device, events, principal, truck } from "../db/schema/index.js";
import type { EventRow } from "./journal.js";

// Who and what acted, in words. The journal stores ids alone; the names are the
// ones that stand when it is read, so a person renamed since shows under their
// new name throughout.
export type ActorNames = { actorName: string | null; clientName: string | null };
export type NamedEventRow = EventRow & Partial<ActorNames>;

// builtin knows the programs. With an external identity provider there is none,
// and no program has a name here.
export type NameSources = {
  db: Pick<Db, "select">;
  builtin?: Pick<BuiltinAccounts, "clientNames"> | undefined;
};

// actor_id is text, and on old rows an API key's id: only the kinds that name a
// principal are read as one.
const actorPrincipal = sql`case
  when ${events.actorKind} in ('user', 'service', 'device')
    and ${events.actorId} ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  then ${events.actorId}::uuid end`;

// A page of the journal with its names.
export async function readEvents(
  { db, builtin }: NameSources,
  conds: SQL[],
  limit: number,
  order: "oldest" | "newest" = "oldest",
): Promise<NamedEventRow[]> {
  const rows = await db
    .select({ ...getTableColumns(events), personName: principal.displayName, truckUnit: truck.unitNumber })
    .from(events)
    .leftJoin(principal, eq(principal.id, actorPrincipal))
    .leftJoin(device, and(eq(events.actorKind, "device"), eq(device.id, principal.id)))
    .leftJoin(truck, eq(truck.id, device.truckId))
    .where(and(...conds))
    .orderBy(order === "newest" ? desc(events.id) : events.id)
    .limit(limit);
  const clientIds = [...new Set(rows.flatMap((r) => r.clientId ?? []))];
  const clients = clientIds.length ? await builtin?.clientNames(clientIds) : undefined;
  return rows.map(({ personName, truckUnit, ...event }) => ({
    ...event,
    actorName: event.actorKind === "device" ? truckUnit : personName,
    clientName: (event.clientId !== null && clients?.get(event.clientId)) || null,
  }));
}

export const readEvent = async (from: NameSources, id: number): Promise<NamedEventRow | undefined> =>
  (await readEvents(from, [eq(events.id, id)], 1))[0];

// The names this caller is shown: every one, for the office. A driver or a
// truck's tablet, which reads only its own trips, is not told who in the office
// did what; it sees the names on what it did itself.
export function namesFor(p: Principal, e: NamedEventRow): ActorNames {
  const own = p.kind !== "anonymous" && e.actorId === p.principalId;
  const office = p.kind === "token" && reachOf(p, SCOPE.tripsRead).kind !== "own";
  if (!own && !office) return { actorName: null, clientName: null };
  return { actorName: e.actorName ?? null, clientName: e.clientName ?? null };
}
