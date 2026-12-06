CREATE TABLE "customer" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"billing_line1" text,
	"billing_line2" text,
	"billing_city" text,
	"billing_state" text,
	"billing_postal_code" text,
	"billing_country" text,
	"billing_email" text,
	"phone" text,
	"notes" text,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_billing_address_whole" CHECK (("customer"."billing_line1" is null) = ("customer"."billing_city" is null)
        and ("customer"."billing_line1" is null) = ("customer"."billing_state" is null)
        and ("customer"."billing_line1" is null) = ("customer"."billing_country" is null)
        and ("customer"."billing_line1" is not null or ("customer"."billing_line2" is null and "customer"."billing_postal_code" is null))),
	CONSTRAINT "customer_billing_country_code" CHECK ("customer"."billing_country" ~ '^[A-Z]{2}$')
);
--> statement-breakpoint
CREATE TABLE "load" (
	"id" uuid PRIMARY KEY NOT NULL,
	"load_number" text NOT NULL,
	"customer_id" uuid NOT NULL,
	"kind" text DEFAULT 'freight' NOT NULL,
	"customer_ref" text,
	"commodity" text,
	"weight_lbs" integer,
	"piece_count" integer,
	"equipment_type" text,
	"miles" numeric(8, 1),
	"special_instructions" text,
	"notes" text,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancel_reason" text,
	"cancel_note" text,
	"invoiced_at" timestamp with time zone,
	"invoiced_by" uuid,
	"invoice_number" text,
	"invoiced_on" date,
	"status" text GENERATED ALWAYS AS (case when invoiced_at is not null then 'invoiced' when cancelled_at is not null then 'cancelled' else 'open' end) STORED NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "load_kind_known" CHECK ("load"."kind" in ('freight', 'administrative')),
	CONSTRAINT "load_equipment_type_known" CHECK ("load"."equipment_type" in ('dry_van', 'reefer', 'flatbed', 'step_deck', 'double_drop', 'conestoga', 'tanker', 'hopper', 'dump', 'container_chassis', 'car_hauler', 'other')),
	CONSTRAINT "load_weight_range" CHECK ("load"."weight_lbs" between 0 and 1000000),
	CONSTRAINT "load_piece_count_range" CHECK ("load"."piece_count" between 0 and 1000000),
	CONSTRAINT "load_miles_range" CHECK ("load"."miles" >= 0),
	CONSTRAINT "load_cancel_reason_known" CHECK ("load"."cancel_reason" in ('tonu', 'customer_cancelled', 'no_driver_available', 'equipment_failure', 'weather', 'other')),
	CONSTRAINT "load_cancellation_whole" CHECK (("load"."cancelled_at" is null) = ("load"."cancelled_by" is null)
        and ("load"."cancelled_at" is null) = ("load"."cancel_reason" is null)
        and ("load"."cancelled_at" is not null or "load"."cancel_note" is null)),
	CONSTRAINT "load_cancel_other_note" CHECK ("load"."cancel_reason" <> 'other' or "load"."cancel_note" is not null),
	CONSTRAINT "load_invoice_whole" CHECK (("load"."invoiced_at" is null) = ("load"."invoiced_by" is null)
        and ("load"."invoiced_at" is null) = ("load"."invoiced_on" is null)
        and ("load"."invoiced_at" is not null or "load"."invoice_number" is null)),
	CONSTRAINT "load_invoice_after_cancel" CHECK ("load"."invoiced_at" is null or "load"."cancelled_at" is null or "load"."cancel_reason" = 'tonu')
);
--> statement-breakpoint
CREATE TABLE "load_booked_rate_item" (
	"id" uuid PRIMARY KEY NOT NULL,
	"load_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"type" text NOT NULL,
	"description" text,
	"amount" numeric(12, 2) NOT NULL,
	CONSTRAINT "load_booked_rate_item_position_range" CHECK ("load_booked_rate_item"."position" >= 1),
	CONSTRAINT "load_booked_rate_item_type_known" CHECK ("load_booked_rate_item"."type" in ('linehaul', 'fuel_surcharge', 'detention', 'layover', 'lumper', 'stop_off', 'tonu', 'accessorial', 'other'))
);
--> statement-breakpoint
CREATE TABLE "load_number_counter" (
	"year" integer PRIMARY KEY NOT NULL,
	"last" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "load_rate_item" (
	"id" uuid PRIMARY KEY NOT NULL,
	"load_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"type" text NOT NULL,
	"description" text,
	"amount" numeric(12, 2) NOT NULL,
	CONSTRAINT "load_rate_item_position_range" CHECK ("load_rate_item"."position" >= 1),
	CONSTRAINT "load_rate_item_type_known" CHECK ("load_rate_item"."type" in ('linehaul', 'fuel_surcharge', 'detention', 'layover', 'lumper', 'stop_off', 'tonu', 'accessorial', 'other'))
);
--> statement-breakpoint
CREATE TABLE "load_stop" (
	"id" uuid PRIMARY KEY NOT NULL,
	"load_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"type" text NOT NULL,
	"service_type" text,
	"facility_id" uuid NOT NULL,
	"timezone" text NOT NULL,
	"appointment_start" timestamp with time zone NOT NULL,
	"appointment_end" timestamp with time zone,
	"reference" text,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "load_stop_position_range" CHECK ("load_stop"."position" >= 1),
	CONSTRAINT "load_stop_type_known" CHECK ("load_stop"."type" in ('pickup', 'delivery')),
	CONSTRAINT "load_stop_service_type_fits" CHECK ("load_stop"."service_type" is null
        or ("load_stop"."type" = 'pickup' and "load_stop"."service_type" in ('pre_loaded', 'live_load', 'relay'))
        or ("load_stop"."type" = 'delivery' and "load_stop"."service_type" in ('live_unload', 'drop_and_hook', 'relay'))),
	CONSTRAINT "load_stop_window_order" CHECK ("load_stop"."appointment_end" is null or "load_stop"."appointment_end" >= "load_stop"."appointment_start")
);
--> statement-breakpoint
ALTER TABLE "customer" ADD CONSTRAINT "customer_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load" ADD CONSTRAINT "load_customer_id_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load" ADD CONSTRAINT "load_cancelled_by_principal_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load" ADD CONSTRAINT "load_invoiced_by_principal_id_fk" FOREIGN KEY ("invoiced_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load" ADD CONSTRAINT "load_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load_booked_rate_item" ADD CONSTRAINT "load_booked_rate_item_load_id_load_id_fk" FOREIGN KEY ("load_id") REFERENCES "public"."load"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load_rate_item" ADD CONSTRAINT "load_rate_item_load_id_load_id_fk" FOREIGN KEY ("load_id") REFERENCES "public"."load"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load_stop" ADD CONSTRAINT "load_stop_load_id_load_id_fk" FOREIGN KEY ("load_id") REFERENCES "public"."load"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load_stop" ADD CONSTRAINT "load_stop_facility_id_facility_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facility"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "customer_name_active" ON "customer" USING btree (lower("name")) WHERE "customer"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "customer_name_trgm_idx" ON "customer" USING gin ("name" gin_trgm_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "load_customer_number_live" ON "load" USING btree ("customer_id",lower("load_number")) WHERE "load"."cancelled_at" is null;--> statement-breakpoint
CREATE INDEX "load_customer_idx" ON "load" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "load_status_idx" ON "load" USING btree ("status");--> statement-breakpoint
CREATE INDEX "load_number_idx" ON "load" USING btree (lower("load_number"));--> statement-breakpoint
CREATE INDEX "load_tags_idx" ON "load" USING gin ("tags");--> statement-breakpoint
CREATE UNIQUE INDEX "load_booked_rate_item_position" ON "load_booked_rate_item" USING btree ("load_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "load_rate_item_position" ON "load_rate_item" USING btree ("load_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "load_stop_position" ON "load_stop" USING btree ("load_id","position");--> statement-breakpoint
CREATE INDEX "load_stop_facility_idx" ON "load_stop" USING btree ("facility_id");