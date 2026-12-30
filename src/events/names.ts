import { and, desc, eq, getTableColumns, type SQL, sql } from "drizzle-orm";
import type { BuiltinAccounts } from "../core/auth/builtin.js";
import { hidePlaceholderAddresses } from "../core/auth/email.js";
import type { Principal } from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import type { Db } from "../db/client.js";
import { device, events, principal, truck } from "../db/schema/index.js";
import { currentTenantId } from "../tenancy/context.js";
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
    // A made-up address is hidden here as it is on the principal.
    actorName:
      event.actorKind === "device"
        ? truckUnit
        : personName === null
          ? null
          : hidePlaceholderAddresses(personName),
    clientName: (event.clientId !== null && clients?.get(event.clientId)) || null,
  }));
}

const LIVE_NAME_MS = 60_000;
const LIVE_NAMES_MAX = 1_000;

// How the bus reads an event once it is announced, one at a time for every
// stream of every tenant. So a program's name is kept for a minute rather than
// asked for each time, and failing to learn it costs the name, never the event:
// a lost event ends every stream (src/events/bus.ts).
export function liveEventReader({ db, builtin }: NameSources) {
  const kept = new Map<string, { name: string | null; until: number }>();
  const nameOf = async (clientId: string): Promise<string | null> => {
    const key = `${currentTenantId()} ${clientId}`;
    const known = kept.get(key);
    if (known && Date.now() < known.until) return known.name;
    try {
      const name = (await builtin?.clientNames([clientId]))?.get(clientId) ?? null;
      if (kept.size >= LIVE_NAMES_MAX) kept.clear();
      kept.set(key, { name, until: Date.now() + LIVE_NAME_MS });
      return name;
    } catch (err) {
      console.error("events: a program's name could not be read", err);
      return null;
    }
  };
  return async (id: number): Promise<NamedEventRow | undefined> => {
    const [event] = await readEvents({ db }, [eq(events.id, id)], 1);
    if (!event) return undefined;
    return event.clientId && builtin ? { ...event, clientName: await nameOf(event.clientId) } : event;
  };
}

// The names this caller is shown: every one, for the office. A driver or a
// truck's tablet is not told who in the office did what; it sees the names on
// what it did itself. A token may ask for fewer scopes than its person has, so
// without trips:read anything that marks a driver counts: a driver profile, or
// a scope over one's own records only.
export function namesFor(p: Principal, e: NamedEventRow): ActorNames {
  if (!isToldWho(p, e.actorId)) return { actorName: null, clientName: null };
  return { actorName: e.actorName ?? null, clientName: e.clientName ?? null };
}

// Whether this caller is told who the principal behind an act is.
export const isToldWho = (p: Principal, actorId: string | null): boolean =>
  (p.kind !== "anonymous" && actorId === p.principalId) ||
  (p.kind === "token" &&
    (hasScope(p.scopes, SCOPE.tripsRead) ||
      (!p.driverProfileId && !p.scopes.some((s) => s.endsWith(":self")))));
