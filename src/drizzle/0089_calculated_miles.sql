-- Whose number a trip's or load's miles are. Miles already there are a
-- person's, and stay without a source. A trip delivered by now with none is
-- left empty for a person: what it pays doesn't change by itself.
SET LOCAL lock_timeout = '30s';--> statement-breakpoint
ALTER TABLE "load" ADD COLUMN "miles_source" text;--> statement-breakpoint
ALTER TABLE "trip" ADD COLUMN "loaded_miles_source" text;--> statement-breakpoint
ALTER TABLE "trip" ADD COLUMN "deadhead_miles_source" text;--> statement-breakpoint
ALTER TABLE "load" ADD CONSTRAINT "load_miles_source_known" CHECK ("load"."miles_source" in ('entered', 'calculated'));--> statement-breakpoint
ALTER TABLE "load" ADD CONSTRAINT "load_miles_source_whole" CHECK ("load"."miles" is not null or "load"."miles_source" is distinct from 'calculated');--> statement-breakpoint
ALTER TABLE "trip" ADD CONSTRAINT "trip_loaded_miles_source_known" CHECK ("trip"."loaded_miles_source" in ('entered', 'calculated'));--> statement-breakpoint
ALTER TABLE "trip" ADD CONSTRAINT "trip_loaded_miles_source_whole" CHECK ("trip"."loaded_miles" is not null or "trip"."loaded_miles_source" is distinct from 'calculated');--> statement-breakpoint
ALTER TABLE "trip" ADD CONSTRAINT "trip_deadhead_miles_source_known" CHECK ("trip"."deadhead_miles_source" in ('entered', 'calculated'));--> statement-breakpoint
ALTER TABLE "trip" ADD CONSTRAINT "trip_deadhead_miles_source_whole" CHECK ("trip"."deadhead_miles" is not null or "trip"."deadhead_miles_source" is distinct from 'calculated');--> statement-breakpoint
UPDATE "trip" SET
  "loaded_miles_source" = CASE WHEN "loaded_miles" IS NULL THEN 'entered' END,
  "deadhead_miles_source" = CASE WHEN "deadhead_miles" IS NULL THEN 'entered' END
WHERE "delivered_at" IS NOT NULL AND ("loaded_miles" IS NULL OR "deadhead_miles" IS NULL);
