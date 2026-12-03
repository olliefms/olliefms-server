CREATE TABLE "trailer" (
	"id" uuid PRIMARY KEY NOT NULL,
	"unit_number" text NOT NULL,
	"terminal_id" uuid,
	"year" integer,
	"make" text,
	"vin" text,
	"plate" text,
	"plate_state" text,
	"notes" text,
	"out_of_service_at" timestamp with time zone,
	"out_of_service_reason" text,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"type" text NOT NULL,
	"length_feet" double precision,
	"ownership" text DEFAULT 'fleet' NOT NULL,
	"owner_name" text,
	CONSTRAINT "trailer_year_range" CHECK ("trailer"."year" between 1900 and 2100),
	CONSTRAINT "trailer_length_range" CHECK ("trailer"."length_feet" > 0 and "trailer"."length_feet" <= 100),
	CONSTRAINT "trailer_type_known" CHECK ("trailer"."type" in ('dry_van', 'reefer', 'flatbed', 'step_deck', 'double_drop', 'conestoga', 'tanker', 'hopper', 'dump', 'container_chassis', 'car_hauler', 'other')),
	CONSTRAINT "trailer_ownership_known" CHECK ("trailer"."ownership" in ('fleet', 'carrier', 'customer', 'other')),
	CONSTRAINT "trailer_out_of_service_reason" CHECK ("trailer"."out_of_service_reason" is null or "trailer"."out_of_service_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "trailer_hitch" (
	"id" uuid PRIMARY KEY NOT NULL,
	"trailer_id" uuid NOT NULL,
	"truck_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"hooked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"hooked_by" uuid NOT NULL,
	"dropped_at" timestamp with time zone,
	"dropped_by" uuid,
	CONSTRAINT "trailer_hitch_position" CHECK ("trailer_hitch"."position" >= 0),
	CONSTRAINT "trailer_hitch_order" CHECK ("trailer_hitch"."dropped_at" is null or "trailer_hitch"."dropped_at" >= "trailer_hitch"."hooked_at"),
	CONSTRAINT "trailer_hitch_dropped_by" CHECK (("trailer_hitch"."dropped_at" is null) = ("trailer_hitch"."dropped_by" is null))
);
--> statement-breakpoint
CREATE TABLE "truck" (
	"id" uuid PRIMARY KEY NOT NULL,
	"unit_number" text NOT NULL,
	"terminal_id" uuid,
	"year" integer,
	"make" text,
	"vin" text,
	"plate" text,
	"plate_state" text,
	"notes" text,
	"out_of_service_at" timestamp with time zone,
	"out_of_service_reason" text,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"model" text,
	CONSTRAINT "truck_year_range" CHECK ("truck"."year" between 1900 and 2100),
	CONSTRAINT "truck_out_of_service_reason" CHECK ("truck"."out_of_service_reason" is null or "truck"."out_of_service_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "truck_seat" (
	"id" uuid PRIMARY KEY NOT NULL,
	"truck_id" uuid NOT NULL,
	"driver_id" uuid NOT NULL,
	"seated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"seated_by" uuid NOT NULL,
	"unseated_at" timestamp with time zone,
	"unseated_by" uuid,
	CONSTRAINT "truck_seat_order" CHECK ("truck_seat"."unseated_at" is null or "truck_seat"."unseated_at" >= "truck_seat"."seated_at"),
	CONSTRAINT "truck_seat_unseated_by" CHECK (("truck_seat"."unseated_at" is null) = ("truck_seat"."unseated_by" is null))
);
--> statement-breakpoint
CREATE TABLE "driver" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"principal_id" uuid,
	"terminal_id" uuid,
	"phone" text,
	"email" text,
	"license_number" text,
	"license_state" text,
	"license_expires_on" date,
	"cdl_class" text,
	"cdl_endorsements" text[] DEFAULT '{}'::text[] NOT NULL,
	"medical_card_expires_on" date,
	"hired_on" date,
	"date_of_birth" date,
	"notes" text,
	"has_pet" boolean,
	"smokes" boolean,
	"declared_at" timestamp with time zone,
	"declared_by" uuid,
	"loaded_rate_per_mile" numeric(8, 4),
	"deadhead_rate_per_mile" numeric(8, 4),
	"extra_stop_fee" numeric(8, 4),
	"detention_rate_per_hour" numeric(8, 4),
	"free_dwell_minutes" integer,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "driver_cdl_class" CHECK ("driver"."cdl_class" in ('A', 'B', 'C')),
	CONSTRAINT "driver_cdl_endorsements" CHECK ("driver"."cdl_endorsements" <@ array['H', 'N', 'P', 'S', 'T', 'X']::text[]),
	CONSTRAINT "driver_declared_by" CHECK (("driver"."declared_at" is null) = ("driver"."declared_by" is null)),
	CONSTRAINT "driver_free_dwell_range" CHECK ("driver"."free_dwell_minutes" between 0 and 10080)
);
--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "loaded_rate_per_mile" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "deadhead_rate_per_mile" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "extra_stop_fee" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "detention_rate_per_hour" numeric(8, 4);--> statement-breakpoint
ALTER TABLE "terminal" ADD COLUMN "free_dwell_minutes" integer;--> statement-breakpoint
ALTER TABLE "trailer" ADD CONSTRAINT "trailer_terminal_id_terminal_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trailer" ADD CONSTRAINT "trailer_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trailer_hitch" ADD CONSTRAINT "trailer_hitch_trailer_id_trailer_id_fk" FOREIGN KEY ("trailer_id") REFERENCES "public"."trailer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trailer_hitch" ADD CONSTRAINT "trailer_hitch_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trailer_hitch" ADD CONSTRAINT "trailer_hitch_hooked_by_principal_id_fk" FOREIGN KEY ("hooked_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trailer_hitch" ADD CONSTRAINT "trailer_hitch_dropped_by_principal_id_fk" FOREIGN KEY ("dropped_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "truck" ADD CONSTRAINT "truck_terminal_id_terminal_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "truck" ADD CONSTRAINT "truck_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "truck_seat" ADD CONSTRAINT "truck_seat_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "truck_seat" ADD CONSTRAINT "truck_seat_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "truck_seat" ADD CONSTRAINT "truck_seat_seated_by_principal_id_fk" FOREIGN KEY ("seated_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "truck_seat" ADD CONSTRAINT "truck_seat_unseated_by_principal_id_fk" FOREIGN KEY ("unseated_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver" ADD CONSTRAINT "driver_principal_id_principal_id_fk" FOREIGN KEY ("principal_id") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver" ADD CONSTRAINT "driver_terminal_id_terminal_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver" ADD CONSTRAINT "driver_declared_by_principal_id_fk" FOREIGN KEY ("declared_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver" ADD CONSTRAINT "driver_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "trailer_unit_number_active" ON "trailer" USING btree (lower("unit_number")) WHERE "trailer"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "trailer_terminal_idx" ON "trailer" USING btree ("terminal_id");--> statement-breakpoint
CREATE UNIQUE INDEX "trailer_hitch_trailer_current" ON "trailer_hitch" USING btree ("trailer_id") WHERE "trailer_hitch"."dropped_at" is null;--> statement-breakpoint
CREATE INDEX "trailer_hitch_truck_idx" ON "trailer_hitch" USING btree ("truck_id","hooked_at");--> statement-breakpoint
CREATE INDEX "trailer_hitch_trailer_idx" ON "trailer_hitch" USING btree ("trailer_id","hooked_at");--> statement-breakpoint
CREATE UNIQUE INDEX "truck_unit_number_active" ON "truck" USING btree (lower("unit_number")) WHERE "truck"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "truck_terminal_idx" ON "truck" USING btree ("terminal_id");--> statement-breakpoint
CREATE UNIQUE INDEX "truck_seat_driver_current" ON "truck_seat" USING btree ("driver_id") WHERE "truck_seat"."unseated_at" is null;--> statement-breakpoint
CREATE INDEX "truck_seat_truck_idx" ON "truck_seat" USING btree ("truck_id","seated_at");--> statement-breakpoint
CREATE INDEX "truck_seat_driver_idx" ON "truck_seat" USING btree ("driver_id","seated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "driver_principal_unique" ON "driver" USING btree ("principal_id");--> statement-breakpoint
CREATE INDEX "driver_terminal_idx" ON "driver" USING btree ("terminal_id");--> statement-breakpoint
ALTER TABLE "terminal" ADD CONSTRAINT "terminal_free_dwell_range" CHECK ("terminal"."free_dwell_minutes" between 0 and 10080);