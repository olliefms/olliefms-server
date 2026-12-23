-- Trips whose trailers are only what their truck pulls (docs/design/trip-trailers.md).
ALTER TABLE "trip" ADD COLUMN "trailers_follow_truck" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "trip" ADD CONSTRAINT "trip_trailers_follow" CHECK (not "trip"."trailers_follow_truck" or "trip"."truck_id" is not null);--> statement-breakpoint
-- A trip not dispatched yet with just the trailers its truck pulls now follows
-- the truck: the apps filled them in from it.
UPDATE "trip" SET "trailers_follow_truck" = true
WHERE "status" IN ('planned', 'assigned') AND "truck_id" IS NOT NULL
  AND (SELECT coalesce(array_agg(t."trailer_id" ORDER BY t."position"), '{}') FROM "trip_trailer" t WHERE t."trip_id" = "trip"."id")
    = (SELECT coalesce(array_agg(h."trailer_id" ORDER BY h."position"), '{}') FROM "trailer_hitch" h WHERE h."truck_id" = "trip"."truck_id" AND h."dropped_at" IS NULL);
