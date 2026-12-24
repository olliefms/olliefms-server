import { desc, inArray } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { load, loadStop } from "../db/schema/index.js";
import { fillLoadMiles } from "../loads/store.js";
import { tenantTunables } from "../tenancy/settings.js";
import { fillTripMiles } from "../trips/store.js";
import { type Fills, fillsBy, refill } from "./legs.js";
import type { RouteProvider } from "./router.js";
import { loadFieldOf, loadRoutesOf, openLoads, openTrips, routesOf, tripFieldsOf } from "./store.js";

// Fills in the miles nobody entered, and keeps them in step: what a write to
// the record itself doesn't see (an answer from the routing service, a facility
// moved, the trip before changed, a load's stops moved under its trip).

// What fills in the current tenant's empty miles on a server that asks this
// service (null: no routing).
export async function fillsMiles(db: Pick<Tx, "select">, provider: RouteProvider | null): Promise<Fills> {
  return provider === null ? "none" : fillsBy(provider, (await tenantTunables(db)).milesFill);
}

type Stale = { what: string; id: string; fill: (tx: Tx, id: string, fills: Fills) => Promise<unknown> };

// The current tenant's trips and loads whose miles are not what they should
// be, as far as can be seen without locks.
async function* staleMiles(db: Db, fills: Fills): AsyncGenerator<Stale> {
  for await (const trips of openTrips(db)) {
    const routes = await routesOf(db, trips);
    const stale = trips.filter((t) =>
      Object.values(tripFieldsOf(t, routes.get(t.id) ?? [])).some((f) => refill(f, fills)),
    );
    for (const t of stale) yield { what: "trip", id: t.id, fill: fillTripMiles };
  }
  for await (const ids of openLoads(db)) {
    if (!ids.length) continue;
    const routes = await loadRoutesOf(db, ids);
    const rows = await db
      .select({ id: load.id, miles: load.miles, milesSource: load.milesSource })
      .from(load)
      .where(inArray(load.id, ids));
    const ends = await db
      .selectDistinctOn([loadStop.loadId], { id: loadStop.loadId, type: loadStop.type })
      .from(loadStop)
      .where(inArray(loadStop.loadId, ids))
      .orderBy(loadStop.loadId, desc(loadStop.position));
    const last = new Map(ends.map((s) => [s.id, s.type]));
    const stale = rows.filter((l) =>
      refill(loadFieldOf(l, routes.get(l.id) ?? [], last.get(l.id) === "delivery"), fills),
    );
    for (const l of stale) yield { what: "load", id: l.id, fill: fillLoadMiles };
  }
}

export async function anyStaleMiles(db: Db, provider: RouteProvider): Promise<boolean> {
  for await (const _ of staleMiles(db, await fillsMiles(db, provider))) return true;
  return false;
}

// Each in a transaction of its own, judged again under its locks. Stops at
// until, and says whether it got to the end.
export async function fillMiles(db: Db, provider: RouteProvider, until: number): Promise<boolean> {
  const fills = await fillsMiles(db, provider);
  for await (const { what, id, fill } of staleMiles(db, fills)) {
    if (Date.now() >= until) return false;
    try {
      await db.transaction((tx) => fill(tx, id, fills));
    } catch (err) {
      // One record that fails holds up no other.
      console.warn(
        `miles.fill: ${what} ${id} could not be filled in:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return true;
}
