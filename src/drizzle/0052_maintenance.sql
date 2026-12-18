-- Tenant tables: tenant_id from the connection, forced row-level security.
CREATE TABLE "maintenance_assignment" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"program_id" uuid NOT NULL,
	"truck_id" uuid,
	"trailer_id" uuid,
	"started_on" date NOT NULL,
	"start_odometer" integer,
	"start_engine_hours" numeric(8, 1),
	"overrides" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "maintenance_assignment_one_unit" CHECK (num_nonnulls("maintenance_assignment"."truck_id", "maintenance_assignment"."trailer_id") = 1),
	CONSTRAINT "maintenance_assignment_start_odometer" CHECK ("maintenance_assignment"."start_odometer" is null or "maintenance_assignment"."start_odometer" >= 0),
	CONSTRAINT "maintenance_assignment_start_hours" CHECK ("maintenance_assignment"."start_engine_hours" is null or "maintenance_assignment"."start_engine_hours" >= 0)
);
--> statement-breakpoint
CREATE TABLE "maintenance_program" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"applies_to" text NOT NULL,
	"notes" text,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "maintenance_program_applies_to_known" CHECK ("maintenance_program"."applies_to" in ('truck', 'trailer'))
);
--> statement-breakpoint
CREATE TABLE "maintenance_record" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"truck_id" uuid,
	"trailer_id" uuid,
	"category" text NOT NULL,
	"system_code" text,
	"description" text NOT NULL,
	"notes" text,
	"service_id" uuid,
	"vendor" text,
	"facility_id" uuid,
	"work_order_ref" text,
	"odometer" integer,
	"engine_hours" numeric(8, 1),
	"scheduled_for" date,
	"started_at" timestamp with time zone,
	"completed_on" date,
	"completed_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancel_reason" text,
	"annual_inspection" boolean DEFAULT false NOT NULL,
	"out_of_service_set_at" timestamp with time zone,
	"status" text GENERATED ALWAYS AS (case when cancelled_at is not null then 'cancelled'
          when completed_on is not null then 'completed'
          when started_at is not null then 'in_progress' else 'open' end) STORED NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "maintenance_record_one_unit" CHECK (num_nonnulls("maintenance_record"."truck_id", "maintenance_record"."trailer_id") = 1),
	CONSTRAINT "maintenance_record_category_known" CHECK ("maintenance_record"."category" in ('preventive_maintenance', 'inspection', 'oil_change', 'tires', 'brakes', 'engine', 'electrical', 'body', 'reefer', 'recall', 'repair', 'other')),
	CONSTRAINT "maintenance_record_system_code" CHECK ("maintenance_record"."system_code" is null or "maintenance_record"."system_code" ~ '^[0-9]{3}$'),
	CONSTRAINT "maintenance_record_odometer" CHECK ("maintenance_record"."odometer" is null or "maintenance_record"."odometer" >= 0),
	CONSTRAINT "maintenance_record_engine_hours" CHECK ("maintenance_record"."engine_hours" is null or "maintenance_record"."engine_hours" >= 0),
	CONSTRAINT "maintenance_record_completed_whole" CHECK (("maintenance_record"."completed_on" is null) = ("maintenance_record"."completed_by" is null)),
	CONSTRAINT "maintenance_record_cancelled_whole" CHECK (("maintenance_record"."cancelled_at" is null) = ("maintenance_record"."cancelled_by" is null)
        and ("maintenance_record"."cancelled_at" is null) = ("maintenance_record"."cancel_reason" is null)),
	CONSTRAINT "maintenance_record_done_once" CHECK ("maintenance_record"."completed_on" is null or "maintenance_record"."cancelled_at" is null)
);
--> statement-breakpoint
CREATE TABLE "maintenance_service" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"program_id" uuid NOT NULL,
	"name" text NOT NULL,
	"category" text NOT NULL,
	"every_miles" integer,
	"every_engine_hours" integer,
	"every_days" integer,
	"position" integer NOT NULL,
	CONSTRAINT "maintenance_service_category_known" CHECK ("maintenance_service"."category" in ('preventive_maintenance', 'inspection', 'oil_change', 'tires', 'brakes', 'engine', 'electrical', 'body', 'reefer', 'recall', 'repair', 'other')),
	CONSTRAINT "maintenance_service_interval" CHECK (num_nonnulls("maintenance_service"."every_miles", "maintenance_service"."every_engine_hours", "maintenance_service"."every_days") >= 1
        and coalesce("maintenance_service"."every_miles", 1) > 0 and coalesce("maintenance_service"."every_engine_hours", 1) > 0
        and coalesce("maintenance_service"."every_days", 1) > 0)
);
--> statement-breakpoint
ALTER TABLE "document_link" DROP CONSTRAINT "document_link_one_record";--> statement-breakpoint
DROP INDEX "document_link_once";--> statement-breakpoint
ALTER TABLE "document_link" ADD COLUMN "maintenance_id" uuid;--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "maintenance_id" uuid;--> statement-breakpoint
ALTER TABLE "maintenance_assignment" ADD CONSTRAINT "maintenance_assignment_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_assignment" ADD CONSTRAINT "maintenance_assignment_program_id_maintenance_program_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."maintenance_program"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_assignment" ADD CONSTRAINT "maintenance_assignment_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_assignment" ADD CONSTRAINT "maintenance_assignment_trailer_id_trailer_id_fk" FOREIGN KEY ("trailer_id") REFERENCES "public"."trailer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_program" ADD CONSTRAINT "maintenance_program_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_program" ADD CONSTRAINT "maintenance_program_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_record" ADD CONSTRAINT "maintenance_record_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_record" ADD CONSTRAINT "maintenance_record_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_record" ADD CONSTRAINT "maintenance_record_trailer_id_trailer_id_fk" FOREIGN KEY ("trailer_id") REFERENCES "public"."trailer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_record" ADD CONSTRAINT "maintenance_record_service_id_maintenance_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."maintenance_service"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_record" ADD CONSTRAINT "maintenance_record_facility_id_facility_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facility"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_record" ADD CONSTRAINT "maintenance_record_completed_by_principal_id_fk" FOREIGN KEY ("completed_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_record" ADD CONSTRAINT "maintenance_record_cancelled_by_principal_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_record" ADD CONSTRAINT "maintenance_record_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_service" ADD CONSTRAINT "maintenance_service_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_service" ADD CONSTRAINT "maintenance_service_program_id_maintenance_program_id_fk" FOREIGN KEY ("program_id") REFERENCES "public"."maintenance_program"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "maintenance_assignment_unit" ON "maintenance_assignment" USING btree ("tenant_id","program_id",coalesce("truck_id", "trailer_id"));--> statement-breakpoint
CREATE INDEX "maintenance_assignment_truck_idx" ON "maintenance_assignment" USING btree ("truck_id") WHERE "maintenance_assignment"."truck_id" is not null;--> statement-breakpoint
CREATE INDEX "maintenance_assignment_trailer_idx" ON "maintenance_assignment" USING btree ("trailer_id") WHERE "maintenance_assignment"."trailer_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "maintenance_program_name_active" ON "maintenance_program" USING btree ("tenant_id",lower("name")) WHERE "maintenance_program"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "maintenance_record_truck_idx" ON "maintenance_record" USING btree ("truck_id","completed_on") WHERE "maintenance_record"."truck_id" is not null;--> statement-breakpoint
CREATE INDEX "maintenance_record_trailer_idx" ON "maintenance_record" USING btree ("trailer_id","completed_on") WHERE "maintenance_record"."trailer_id" is not null;--> statement-breakpoint
CREATE INDEX "maintenance_record_status_idx" ON "maintenance_record" USING btree ("tenant_id","status","id");--> statement-breakpoint
CREATE INDEX "maintenance_record_service_idx" ON "maintenance_record" USING btree ("service_id") WHERE "maintenance_record"."service_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "maintenance_service_name" ON "maintenance_service" USING btree ("tenant_id","program_id",lower("name"));--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_maintenance_id_maintenance_record_id_fk" FOREIGN KEY ("maintenance_id") REFERENCES "public"."maintenance_record"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_maintenance_id_maintenance_record_id_fk" FOREIGN KEY ("maintenance_id") REFERENCES "public"."maintenance_record"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_link_maintenance_idx" ON "document_link" USING btree ("maintenance_id") WHERE "document_link"."maintenance_id" is not null;--> statement-breakpoint
CREATE INDEX "expense_maintenance_idx" ON "expense" USING btree ("maintenance_id") WHERE "expense"."maintenance_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "document_link_once" ON "document_link" USING btree ("document_id",coalesce("load_id", "load_stop_id", "trip_id", "trip_stop_id", "driver_id", "truck_id", "trailer_id", "customer_id", "expense_id", "maintenance_id"));--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_one_record" CHECK (num_nonnulls("document_link"."load_id", "document_link"."load_stop_id", "document_link"."trip_id", "document_link"."trip_stop_id", "document_link"."driver_id", "document_link"."truck_id", "document_link"."trailer_id", "document_link"."customer_id", "document_link"."expense_id", "document_link"."maintenance_id") = 1);--> statement-breakpoint
ALTER TABLE "maintenance_program" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "maintenance_program" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "maintenance_program" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "maintenance_service" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "maintenance_service" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "maintenance_service" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "maintenance_assignment" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "maintenance_assignment" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "maintenance_assignment" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "maintenance_record" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "maintenance_record" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "maintenance_record" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))