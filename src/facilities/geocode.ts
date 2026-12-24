import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { facility } from "../db/schema/index.js";
import { type Geocoder, GeocoderUnavailable } from "../geocoding/geocoder.js";
import { superseded } from "../jobs/queue.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { addressQueryOf, applyGeocode, GEOCODE_JOB, GEOCODE_JOB_ATTEMPTS } from "./store.js";

// The facility.geocode job: geocode a pending facility's address and write what
// came of it. The geocoders are asked outside any transaction (they can take
// seconds); the answer is written in one, and only if the facility still waits
// for it with the same address (applyGeocode).
//
// No match from every geocoder is an answer, written at once as not_found:
// asking again would not change it. A geocoder that could not answer is retried
// with backoff, about three hours in all, and then the facility is failed.
// demo: what a demo company's addresses are looked up in instead, which asks
// nobody (docs/design/demo-company.md, DM14).
export function facilityGeocodeHandler(db: Db, geocoder: Geocoder, demo?: Geocoder): JobHandler {
  const idOf = (payload: Record<string, unknown>) => {
    const id = payload.facilityId;
    if (typeof id !== "string") throw new Error("facility.geocode: payload has no facilityId");
    return id;
  };
  return {
    kind: GEOCODE_JOB,
    lane: "geocode",
    outside: { inDemo: demo ? facilityGeocodeHandler(db, demo).run : "skip" },
    maxAttempts: GEOCODE_JOB_ATTEMPTS,
    // 30s, 1m, 2m, ... capped at an hour.
    backoff: { baseMs: 30_000, capMs: 60 * 60_000 },
    async run(payload) {
      const id = idOf(payload);
      const [row] = await db.select().from(facility).where(eq(facility.id, id));
      if (row?.geocodeStatus !== "pending") return;
      const asked = addressQueryOf(row);
      let match: Awaited<ReturnType<Geocoder["geocode"]>>;
      try {
        match = await geocoder.geocode(asked);
      } catch (err) {
        if (err instanceof GeocoderUnavailable) throw new RetryableJobError(err.message, err.retryAfterMs);
        throw err;
      }
      await db.transaction((tx) =>
        applyGeocode(tx, id, asked, match ? { kind: "match", match } : { kind: "not_found" }),
      );
    },
    // The facility row is locked before looking for a newer job: a write that
    // changes the address queues one in the transaction that holds that lock,
    // so it is either seen here or waits until this has decided.
    async giveUp(payload, _error, job) {
      const id = idOf(payload);
      await db.transaction(async (tx) => {
        const [row] = await tx.select().from(facility).where(eq(facility.id, id)).for("update");
        if (!row || (await superseded(tx, job))) return;
        await applyGeocode(tx, id, addressQueryOf(row), { kind: "failed" });
      });
    },
  };
}
