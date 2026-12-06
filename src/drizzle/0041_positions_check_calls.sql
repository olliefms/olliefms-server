CREATE TABLE "check_call" (
	"id" uuid PRIMARY KEY NOT NULL,
	"trip_id" uuid NOT NULL,
	"trip_stop_id" uuid,
	"driver_id" uuid,
	"recorded_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"delay_reason" text,
	"lat" double precision,
	"lng" double precision,
	"location" text,
	"notes" text,
	"eta" timestamp with time zone,
	"temperature_unit" text,
	"setpoint_temperature" numeric(5, 1),
	"return_temperature" numeric(5, 1),
	"created_by" uuid NOT NULL,
	"on_behalf_of" uuid[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "check_call_status_known" CHECK ("check_call"."status" in ('en_route', 'at_stop', 'delayed', 'issue', 'other')),
	CONSTRAINT "check_call_delay_reason" CHECK (("check_call"."delay_reason" is null or "check_call"."delay_reason" in ('traffic', 'weather', 'breakdown', 'shipper_receiver', 'driver', 'hours_of_service', 'other'))
        and ("check_call"."delay_reason" is null or "check_call"."status" = 'delayed')),
	CONSTRAINT "check_call_coordinates_paired" CHECK (("check_call"."lat" is null) = ("check_call"."lng" is null)),
	CONSTRAINT "check_call_lat_range" CHECK ("check_call"."lat" between -90 and 90),
	CONSTRAINT "check_call_lng_range" CHECK ("check_call"."lng" between -180 and 180),
	CONSTRAINT "check_call_temperature_unit" CHECK (("check_call"."temperature_unit" is null) = ("check_call"."setpoint_temperature" is null and "check_call"."return_temperature" is null))
);
--> statement-breakpoint
CREATE TABLE "position" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "position_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"truck_id" uuid,
	"driver_id" uuid,
	"recorded_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"accuracy_meters" real,
	"heading_degrees" real,
	"speed_mph" real,
	"odometer_miles" numeric(10, 1),
	"source" text NOT NULL,
	"reported_by" uuid NOT NULL,
	CONSTRAINT "position_subject" CHECK ("position"."truck_id" is not null or "position"."driver_id" is not null),
	CONSTRAINT "position_lat_range" CHECK ("position"."lat" between -90 and 90),
	CONSTRAINT "position_lng_range" CHECK ("position"."lng" between -180 and 180),
	CONSTRAINT "position_not_null_island" CHECK (not ("position"."lat" = 0 and "position"."lng" = 0)),
	CONSTRAINT "position_accuracy_range" CHECK ("position"."accuracy_meters" >= 0),
	CONSTRAINT "position_heading_range" CHECK ("position"."heading_degrees" >= 0 and "position"."heading_degrees" < 360),
	CONSTRAINT "position_speed_range" CHECK ("position"."speed_mph" between 0 and 200),
	CONSTRAINT "position_odometer_range" CHECK ("position"."odometer_miles" >= 0),
	CONSTRAINT "position_source_known" CHECK ("position"."source" in ('device', 'driver', 'integration'))
);
--> statement-breakpoint
ALTER TABLE "facility" DROP CONSTRAINT "facility_timezone_source";--> statement-breakpoint
ALTER TABLE "facility" ADD COLUMN "geofence_radius_meters" integer;--> statement-breakpoint
ALTER TABLE "trip_stop" ADD COLUMN "arrival_source" text;--> statement-breakpoint
ALTER TABLE "trip_stop" ADD COLUMN "departure_source" text;--> statement-breakpoint
ALTER TABLE "trip_stop" ADD COLUMN "geofence_paused" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Every actual time recorded before this migration was entered by a person.
UPDATE "trip_stop" SET "arrival_source" = 'manual' WHERE "actual_arrival" IS NOT NULL;--> statement-breakpoint
UPDATE "trip_stop" SET "departure_source" = 'manual' WHERE "actual_departure" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "check_call" ADD CONSTRAINT "check_call_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "check_call" ADD CONSTRAINT "check_call_trip_stop_id_trip_stop_id_fk" FOREIGN KEY ("trip_stop_id") REFERENCES "public"."trip_stop"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "check_call" ADD CONSTRAINT "check_call_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "check_call" ADD CONSTRAINT "check_call_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "position" ADD CONSTRAINT "position_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "position" ADD CONSTRAINT "position_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "position" ADD CONSTRAINT "position_reported_by_principal_id_fk" FOREIGN KEY ("reported_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "check_call_trip_idx" ON "check_call" USING btree ("trip_id","recorded_at");--> statement-breakpoint
CREATE INDEX "check_call_recorded_idx" ON "check_call" USING btree ("recorded_at");--> statement-breakpoint
CREATE UNIQUE INDEX "position_reported_once" ON "position" USING btree ("reported_by","recorded_at");--> statement-breakpoint
CREATE INDEX "position_truck_idx" ON "position" USING btree ("truck_id","recorded_at");--> statement-breakpoint
CREATE INDEX "position_driver_idx" ON "position" USING btree ("driver_id","recorded_at");--> statement-breakpoint
CREATE INDEX "position_recorded_idx" ON "position" USING btree ("recorded_at");--> statement-breakpoint
ALTER TABLE "facility" ADD CONSTRAINT "facility_geofence_radius_range" CHECK ("facility"."geofence_radius_meters" between 50 and 5000);--> statement-breakpoint
ALTER TABLE "facility" ADD CONSTRAINT "facility_timezone_source" CHECK (("facility"."timezone" is null) = ("facility"."timezone_source" is null) and coalesce("facility"."timezone_source" in ('manual', 'coordinates', 'state'), true));--> statement-breakpoint
ALTER TABLE "trip_stop" ADD CONSTRAINT "trip_stop_actual_sources" CHECK (("trip_stop"."actual_arrival" is null) = ("trip_stop"."arrival_source" is null)
        and ("trip_stop"."actual_departure" is null) = ("trip_stop"."departure_source" is null)
        and coalesce("trip_stop"."arrival_source" in ('manual', 'geofence'), true)
        and coalesce("trip_stop"."departure_source" in ('manual', 'geofence'), true));