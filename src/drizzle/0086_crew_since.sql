-- Since when a trip has been under way with its present truck and drivers: a
-- driver is shown the truck's position from then on only. A trip already under
-- way starts from this migration. The default is worked out once, so no row is
-- rewritten.
SET LOCAL lock_timeout = '30s';--> statement-breakpoint
ALTER TABLE "trip" ADD COLUMN "crew_since" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE FUNCTION trip_crew_since() RETURNS trigger AS $$
BEGIN
  IF NEW.truck_id IS DISTINCT FROM OLD.truck_id
    OR NEW.driver_id IS DISTINCT FROM OLD.driver_id
    OR NEW.co_driver_id IS DISTINCT FROM OLD.co_driver_id
    OR ((NEW.dispatched_at IS NOT NULL AND NEW.delivered_at IS NULL AND NEW.cancelled_at IS NULL)
      AND NOT (OLD.dispatched_at IS NOT NULL AND OLD.delivered_at IS NULL AND OLD.cancelled_at IS NULL))
  THEN
    NEW.crew_since := now();
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql--> statement-breakpoint
CREATE TRIGGER trip_crew_since BEFORE UPDATE ON "trip" FOR EACH ROW EXECUTE FUNCTION trip_crew_since();
