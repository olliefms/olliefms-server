CREATE TABLE "trip" (
	"id" uuid PRIMARY KEY NOT NULL,
	"trip_number" text NOT NULL,
	"truck_id" uuid,
	"driver_id" uuid,
	"co_driver_id" uuid,
	"previous_trip_id" uuid,
	"loaded_miles" numeric(8, 1),
	"deadhead_miles" numeric(8, 1),
	"notes" text,
	"internal_notes" text,
	"loaded_rate_per_mile" numeric(8, 4),
	"deadhead_rate_per_mile" numeric(8, 4),
	"extra_stop_fee" numeric(8, 4),
	"detention_rate_per_hour" numeric(8, 4),
	"free_dwell_minutes" integer,
	"late_grace_minutes" integer,
	"tonu_pay" numeric(8, 4),
	"dispatched_at" timestamp with time zone,
	"dispatched_by" uuid,
	"started_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"completed_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancel_reason" text,
	"cancel_note" text,
	"status" text GENERATED ALWAYS AS (case when cancelled_at is not null then 'cancelled' when completed_at is not null then 'completed' when delivered_at is not null then 'delivered' when started_at is not null then 'in_transit' when dispatched_at is not null then 'dispatched' when truck_id is not null and driver_id is not null then 'assigned' else 'planned' end) STORED NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trip_co_driver" CHECK ("trip"."co_driver_id" is null or ("trip"."driver_id" is not null and "trip"."co_driver_id" <> "trip"."driver_id")),
	CONSTRAINT "trip_not_own_previous" CHECK ("trip"."previous_trip_id" is null or "trip"."previous_trip_id" <> "trip"."id"),
	CONSTRAINT "trip_loaded_miles_range" CHECK ("trip"."loaded_miles" >= 0),
	CONSTRAINT "trip_deadhead_miles_range" CHECK ("trip"."deadhead_miles" >= 0),
	CONSTRAINT "trip_free_dwell_range" CHECK ("trip"."free_dwell_minutes" between 0 and 10080),
	CONSTRAINT "trip_late_grace_range" CHECK ("trip"."late_grace_minutes" between 0 and 1440),
	CONSTRAINT "trip_dispatch_whole" CHECK (("trip"."dispatched_at" is null) = ("trip"."dispatched_by" is null)
        and ("trip"."dispatched_at" is not null or "trip"."started_at" is null)
        and ("trip"."started_at" is not null or "trip"."delivered_at" is null)
        and ("trip"."delivered_at" is not null or "trip"."completed_at" is null)),
	CONSTRAINT "trip_completion_whole" CHECK (("trip"."completed_at" is null) = ("trip"."completed_by" is null)),
	CONSTRAINT "trip_cancellation_whole" CHECK (("trip"."cancelled_at" is null) = ("trip"."cancelled_by" is null)
        and ("trip"."cancelled_at" is null) = ("trip"."cancel_reason" is null)
        and ("trip"."cancelled_at" is not null or "trip"."cancel_note" is null)),
	CONSTRAINT "trip_cancel_reason_known" CHECK ("trip"."cancel_reason" in ('tonu', 'customer_cancelled', 'no_driver_available', 'equipment_failure', 'weather', 'other')),
	CONSTRAINT "trip_cancel_other_note" CHECK ("trip"."cancel_reason" <> 'other' or "trip"."cancel_note" is not null),
	CONSTRAINT "trip_cancel_before_start" CHECK ("trip"."cancelled_at" is null or "trip"."started_at" is null),
	CONSTRAINT "trip_tonu_dispatched" CHECK ("trip"."cancel_reason" <> 'tonu' or "trip"."dispatched_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "trip_number_counter" (
	"year" integer PRIMARY KEY NOT NULL,
	"last" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "trip_pay_snapshot" (
	"trip_id" uuid NOT NULL,
	"driver_id" uuid NOT NULL,
	"loaded_rate_per_mile" numeric(8, 4),
	"deadhead_rate_per_mile" numeric(8, 4),
	"extra_stop_fee" numeric(8, 4),
	"detention_rate_per_hour" numeric(8, 4),
	"free_dwell_minutes" integer,
	"late_grace_minutes" integer,
	"tonu_pay" numeric(8, 4),
	"sources" jsonb NOT NULL,
	"taken_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trip_pay_snapshot_trip_id_driver_id_pk" PRIMARY KEY("trip_id","driver_id")
);
--> statement-breakpoint
CREATE TABLE "trip_stop" (
	"id" uuid PRIMARY KEY NOT NULL,
	"trip_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"load_stop_id" uuid,
	"kind" text,
	"facility_id" uuid,
	"timezone" text,
	"appointment_start" timestamp with time zone,
	"appointment_end" timestamp with time zone,
	"label" text,
	"notes" text,
	"eta" timestamp with time zone,
	"actual_arrival" timestamp with time zone,
	"actual_departure" timestamp with time zone,
	"skipped_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trip_stop_position_range" CHECK ("trip_stop"."position" >= 1),
	CONSTRAINT "trip_stop_kind_known" CHECK ("trip_stop"."kind" in ('relay', 'empty_move', 'fuel', 'terminal', 'maintenance', 'waypoint')),
	CONSTRAINT "trip_stop_own_or_load" CHECK (("trip_stop"."load_stop_id" is null) = ("trip_stop"."kind" is not null)
        and ("trip_stop"."load_stop_id" is null) = ("trip_stop"."facility_id" is not null)
        and ("trip_stop"."facility_id" is null) = ("trip_stop"."timezone" is null)
        and ("trip_stop"."load_stop_id" is null or "trip_stop"."appointment_start" is null)),
	CONSTRAINT "trip_stop_window" CHECK (("trip_stop"."appointment_end" is null or ("trip_stop"."appointment_start" is not null and "trip_stop"."appointment_end" >= "trip_stop"."appointment_start"))),
	CONSTRAINT "trip_stop_actuals" CHECK (("trip_stop"."actual_departure" is null or ("trip_stop"."actual_arrival" is not null and "trip_stop"."actual_departure" >= "trip_stop"."actual_arrival"))
        and ("trip_stop"."skipped_at" is null or "trip_stop"."actual_arrival" is null))
);
--> statement-breakpoint
CREATE TABLE "trip_trailer" (
	"trip_id" uuid NOT NULL,
	"trailer_id" uuid NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "trip_trailer_position_range" CHECK ("trip_trailer"."position" between 0 and 2)
);
--> statement-breakpoint
ALTER TABLE "load_stop" ALTER COLUMN "appointment_start" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "late_grace_minutes" integer;--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "tonu_pay" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "load_stop" ADD COLUMN "appointment_kind" text DEFAULT 'appointment' NOT NULL;--> statement-breakpoint
ALTER TABLE "load_stop" ADD COLUMN "label" text;--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "late_grace_minutes" integer;--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "tonu_pay" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "trip" ADD CONSTRAINT "trip_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip" ADD CONSTRAINT "trip_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip" ADD CONSTRAINT "trip_co_driver_id_driver_id_fk" FOREIGN KEY ("co_driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip" ADD CONSTRAINT "trip_previous_trip_id_trip_id_fk" FOREIGN KEY ("previous_trip_id") REFERENCES "public"."trip"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip" ADD CONSTRAINT "trip_dispatched_by_principal_id_fk" FOREIGN KEY ("dispatched_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip" ADD CONSTRAINT "trip_completed_by_principal_id_fk" FOREIGN KEY ("completed_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip" ADD CONSTRAINT "trip_cancelled_by_principal_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip" ADD CONSTRAINT "trip_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ADD CONSTRAINT "trip_pay_snapshot_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ADD CONSTRAINT "trip_pay_snapshot_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_stop" ADD CONSTRAINT "trip_stop_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_stop" ADD CONSTRAINT "trip_stop_load_stop_id_load_stop_id_fk" FOREIGN KEY ("load_stop_id") REFERENCES "public"."load_stop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_stop" ADD CONSTRAINT "trip_stop_facility_id_facility_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facility"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_trailer" ADD CONSTRAINT "trip_trailer_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_trailer" ADD CONSTRAINT "trip_trailer_trailer_id_trailer_id_fk" FOREIGN KEY ("trailer_id") REFERENCES "public"."trailer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "trip_number_unique" ON "trip" USING btree (lower("trip_number"));--> statement-breakpoint
CREATE INDEX "trip_status_idx" ON "trip" USING btree ("status");--> statement-breakpoint
CREATE INDEX "trip_truck_idx" ON "trip" USING btree ("truck_id");--> statement-breakpoint
CREATE INDEX "trip_driver_idx" ON "trip" USING btree ("driver_id");--> statement-breakpoint
CREATE INDEX "trip_co_driver_idx" ON "trip" USING btree ("co_driver_id");--> statement-breakpoint
CREATE INDEX "trip_previous_idx" ON "trip" USING btree ("previous_trip_id");--> statement-breakpoint
CREATE INDEX "trip_pay_snapshot_driver_idx" ON "trip_pay_snapshot" USING btree ("driver_id");--> statement-breakpoint
CREATE UNIQUE INDEX "trip_stop_position" ON "trip_stop" USING btree ("trip_id","position");--> statement-breakpoint
CREATE INDEX "trip_stop_load_stop_idx" ON "trip_stop" USING btree ("load_stop_id");--> statement-breakpoint
CREATE INDEX "trip_stop_facility_idx" ON "trip_stop" USING btree ("facility_id");--> statement-breakpoint
CREATE UNIQUE INDEX "trip_trailer_position" ON "trip_trailer" USING btree ("trip_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "trip_trailer_once" ON "trip_trailer" USING btree ("trip_id","trailer_id");--> statement-breakpoint
CREATE INDEX "trip_trailer_trailer_idx" ON "trip_trailer" USING btree ("trailer_id");--> statement-breakpoint
ALTER TABLE "driver" ADD CONSTRAINT "driver_late_grace_range" CHECK ("driver"."late_grace_minutes" between 0 and 1440);--> statement-breakpoint
ALTER TABLE "load_stop" ADD CONSTRAINT "load_stop_appointment_kind_known" CHECK ("load_stop"."appointment_kind" in ('to_schedule', 'fcfs', 'appointment'));--> statement-breakpoint
ALTER TABLE "load_stop" ADD CONSTRAINT "load_stop_appointment_fits" CHECK (("load_stop"."appointment_kind" = 'to_schedule' and "load_stop"."appointment_start" is null and "load_stop"."appointment_end" is null)
        or ("load_stop"."appointment_kind" = 'fcfs' and "load_stop"."appointment_start" is not null and "load_stop"."appointment_end" is not null)
        or ("load_stop"."appointment_kind" = 'appointment' and "load_stop"."appointment_start" is not null));--> statement-breakpoint
ALTER TABLE "terminal" ADD CONSTRAINT "terminal_late_grace_range" CHECK ("terminal"."late_grace_minutes" between 0 and 1440);