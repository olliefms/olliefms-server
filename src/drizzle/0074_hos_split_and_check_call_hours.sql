ALTER TABLE "truck" ADD COLUMN "sleeper_berth" boolean;--> statement-breakpoint
ALTER TABLE "check_call" ADD COLUMN "hours_id" uuid;--> statement-breakpoint
ALTER TABLE "driver_hours" ADD COLUMN "split_ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "driver_hours" ADD COLUMN "split_minutes" integer;--> statement-breakpoint
ALTER TABLE "driver_hours" ADD COLUMN "split_sleeper" boolean;--> statement-breakpoint
ALTER TABLE "driver_hours" ADD COLUMN "split_driven_minutes" integer;--> statement-breakpoint
ALTER TABLE "driver_hours" ADD COLUMN "split_counted" boolean;--> statement-breakpoint
ALTER TABLE "check_call" ADD CONSTRAINT "check_call_hours_id_driver_hours_id_fk" FOREIGN KEY ("hours_id") REFERENCES "public"."driver_hours"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_hours" ADD CONSTRAINT "driver_hours_split_whole" CHECK (num_nonnulls("driver_hours"."split_ended_at", "driver_hours"."split_minutes", "driver_hours"."split_sleeper", "driver_hours"."split_counted") in (0, 4)
        and ("driver_hours"."split_driven_minutes" is null or "driver_hours"."split_ended_at" is not null));--> statement-breakpoint
ALTER TABLE "driver_hours" ADD CONSTRAINT "driver_hours_split_range" CHECK ("driver_hours"."split_minutes" between 120 and 2880 and (not "driver_hours"."split_sleeper" or "driver_hours"."split_minutes" >= 420)
        and "driver_hours"."split_driven_minutes" between 0 and 660 and "driver_hours"."split_ended_at" <= "driver_hours"."as_of");