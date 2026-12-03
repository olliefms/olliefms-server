CREATE TABLE "job" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dedupe_key" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer NOT NULL,
	"run_after" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_by" text,
	"locked_until" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_status" CHECK ("job"."status" in ('queued', 'running', 'failed')),
	CONSTRAINT "job_lease" CHECK (("job"."status" = 'running') = ("job"."locked_until" is not null)),
	CONSTRAINT "job_max_attempts" CHECK ("job"."max_attempts" > 0)
);
--> statement-breakpoint
ALTER TABLE "facility" ADD COLUMN "geocode_status" text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "facility" ADD COLUMN "geocode_source" text;--> statement-breakpoint
ALTER TABLE "facility" ADD COLUMN "geocoded_address" text;--> statement-breakpoint
ALTER TABLE "facility" ADD COLUMN "geocoded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "facility" ADD COLUMN "timezone_source" text;--> statement-breakpoint
CREATE INDEX "job_queued_idx" ON "job" USING btree ("run_after") WHERE "job"."status" = 'queued';--> statement-breakpoint
CREATE INDEX "job_running_idx" ON "job" USING btree ("locked_until") WHERE "job"."status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "job_queued_dedupe" ON "job" USING btree ("dedupe_key") WHERE "job"."status" = 'queued';--> statement-breakpoint
-- Facilities from before geocoding: coordinates and a time zone they have were set by hand; one without coordinates is queued to be geocoded.
UPDATE "facility" SET "geocode_status" = 'manual' WHERE "lat" IS NOT NULL;--> statement-breakpoint
UPDATE "facility" SET "timezone_source" = 'manual' WHERE "timezone" IS NOT NULL;--> statement-breakpoint
INSERT INTO "job" ("id", "kind", "payload", "dedupe_key", "max_attempts") SELECT gen_random_uuid(), 'facility.geocode', jsonb_build_object('facilityId', "id"), 'facility.geocode:' || "id", 10 FROM "facility" WHERE "lat" IS NULL;--> statement-breakpoint
ALTER TABLE "facility" ADD CONSTRAINT "facility_geocode_status" CHECK ("facility"."geocode_status" in ('pending', 'geocoded', 'manual', 'not_found', 'failed'));--> statement-breakpoint
ALTER TABLE "facility" ADD CONSTRAINT "facility_geocode_coordinates" CHECK (("facility"."lat" is not null) = ("facility"."geocode_status" in ('geocoded', 'manual')));--> statement-breakpoint
ALTER TABLE "facility" ADD CONSTRAINT "facility_geocode_result" CHECK (("facility"."geocode_status" = 'geocoded') = ("facility"."geocode_source" is not null and "facility"."geocoded_at" is not null));--> statement-breakpoint
ALTER TABLE "facility" ADD CONSTRAINT "facility_timezone_source" CHECK (("facility"."timezone" is null) = ("facility"."timezone_source" is null) and coalesce("facility"."timezone_source" in ('manual', 'coordinates'), true));