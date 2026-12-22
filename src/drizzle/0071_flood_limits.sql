DROP INDEX "position_reported_once";--> statement-breakpoint
ALTER TABLE "job" ADD COLUMN "concurrency_key" text;--> statement-breakpoint
ALTER TABLE "trip_stop" ADD COLUMN "late_recovered" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "position_sender_idx" ON "position" USING btree ("reported_by","received_at");--> statement-breakpoint
ALTER TABLE "position" ADD CONSTRAINT "position_once" UNIQUE NULLS NOT DISTINCT("reported_by","recorded_at","truck_id","driver_id");