ALTER TABLE "facility" ADD COLUMN "geofence_polygon" jsonb;--> statement-breakpoint
ALTER TABLE "facility" ADD COLUMN "hours" jsonb;--> statement-breakpoint
ALTER TABLE "facility" ADD COLUMN "appointment_required" boolean;--> statement-breakpoint
ALTER TABLE "trip_stop" ADD COLUMN "late_closed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "facility" ADD CONSTRAINT "facility_geofence_polygon_points" CHECK (case when jsonb_typeof("facility"."geofence_polygon") = 'array' then jsonb_array_length("facility"."geofence_polygon") between 3 and 100 else "facility"."geofence_polygon" is null end);--> statement-breakpoint
ALTER TABLE "facility" ADD CONSTRAINT "facility_hours_object" CHECK (jsonb_typeof("facility"."hours") = 'object');