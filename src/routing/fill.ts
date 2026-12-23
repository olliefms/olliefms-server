import { desc, inArray } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { load, loadStop } from "../db/schema/index.js";
import { fillLoadMiles } from "../loads/store.js";
import { tenantTunables } from "../tenancy/settings.js";
import { fillTripMiles } from "../trips/store.js";
import { type Fills, refill } from "./legs.js";
import { loadFieldOf, loadRoutesOf, openLoads, openTrips, routesOf, tripFieldsOf } from "./store.js";

// Fills in the miles nobody entered, and keeps them in step: what a write to
// the record itself doesn't see (an answer from the routing service, a facility
// moved, the trip before changed, a load's stops moved under its trip).

// What fills in the current tenant's empty miles; routing: the server has a
// routing service, or its own map.
export async function fillsMiles(db: Pick<Tx, "select">, routing: boolean): Promise<Fills> {
  if (!routing) return "none";
  const { milesFill } = await tenantTunables(db);
  return milesFill === "suggest" ? "none" : milesFill;
}

// The current tenant's open trips and loads, each in a transaction of its own.
// Found without locks, and judged again under them. Stops at until; the next
// pass goes on.
export async function fillMiles(db: Db, until: number): Promise<void> {
  const fills = await fillsMiles(db, true);
  const each = async (what: string, ids: string[], fill: (tx: Tx, id: string) => Promise<unknown>) => {
    for (const id of ids) {
      if (Date.now() >= until) return;
      try {
        await db.transaction((tx) => fill(tx, id));
      } catch (err) {
        // One record that fails holds up no other.
        console.warn(
          `miles: ${what} ${id} could not be filled in:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  };
  for await (const trips of openTrips(db)) {
    const routes = await routesOf(db, trips);
    const stale = trips.filter((t) =>
      Object.values(tripFieldsOf(t, routes.get(t.id) ?? [])).some((f) => refill(f, fills)),
    );
    await each(
      "trip",
      stale.map((t) => t.id),
      (tx, id) => fillTripMiles(tx, id, fills),
    );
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
    await each(
      "load",
      stale.map((l) => l.id),
      (tx, id) => fillLoadMiles(tx, id, fills),
    );
  }
}
