-- Tenant tables: tenant_id from the connection, forced row-level security.
CREATE TABLE "maintenance_defect" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"truck_id" uuid,
	"trailer_id" uuid,
	"category" text NOT NULL,
	"description" text NOT NULL,
	"unsafe" boolean DEFAULT false NOT NULL,
	"odometer" integer,
	"reported_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reported_by" uuid NOT NULL,
	"reported_by_driver_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"maintenance_id" uuid,
	"resolved_at" timestamp with time zone,
	"resolved_by" uuid,
	"resolution" text,
	"resolution_note" text,
	"out_of_service_set_at" timestamp with time zone,
	"status" text GENERATED ALWAYS AS (case when resolved_at is not null then 'resolved'
          when maintenance_id is not null then 'scheduled' else 'open' end) STORED NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "maintenance_defect_one_unit" CHECK (num_nonnulls("maintenance_defect"."truck_id", "maintenance_defect"."trailer_id") = 1),
	CONSTRAINT "maintenance_defect_category_known" CHECK ("maintenance_defect"."category" in ('preventive_maintenance', 'inspection', 'oil_change', 'tires', 'brakes', 'engine', 'electrical', 'body', 'reefer', 'recall', 'repair', 'other')),
	CONSTRAINT "maintenance_defect_odometer" CHECK ("maintenance_defect"."odometer" is null or "maintenance_defect"."odometer" >= 0),
	CONSTRAINT "maintenance_defect_resolved_whole" CHECK (("maintenance_defect"."resolved_at" is null) = ("maintenance_defect"."resolved_by" is null)
        and ("maintenance_defect"."resolved_at" is null) = ("maintenance_defect"."resolution" is null)),
	CONSTRAINT "maintenance_defect_no_repair_reason" CHECK ("maintenance_defect"."resolution" is distinct from 'no_repair_needed' or "maintenance_defect"."resolution_note" is not null),
	CONSTRAINT "maintenance_defect_resolution_known" CHECK ("maintenance_defect"."resolution" is null or "maintenance_defect"."resolution" in ('repaired', 'no_repair_needed'))
);
--> statement-breakpoint
CREATE TABLE "maintenance_defect_ack" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"defect_id" uuid NOT NULL,
	"principal_id" uuid NOT NULL,
	"driver_id" uuid,
	"acknowledged_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "document" DROP CONSTRAINT "document_type_known";--> statement-breakpoint
ALTER TABLE "document_link" DROP CONSTRAINT "document_link_one_record";--> statement-breakpoint
DROP INDEX "document_link_once";--> statement-breakpoint
ALTER TABLE "trailer" ADD COLUMN "added_by" uuid;--> statement-breakpoint
ALTER TABLE "trailer" ADD COLUMN "needs_review" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "document_link" ADD COLUMN "defect_id" uuid;--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "emergency_contact_name" text;--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "emergency_contact_phone" text;--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "emergency_contact_relationship" text;--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "mailing_line1" text;--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "mailing_line2" text;--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "mailing_city" text;--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "mailing_state" text;--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "mailing_postal_code" text;--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "mailing_country" text;--> statement-breakpoint
ALTER TABLE "principal" ADD COLUMN "time_zone" text;--> statement-breakpoint
ALTER TABLE "principal" ADD COLUMN "distance_unit" text;--> statement-breakpoint
ALTER TABLE "principal" ADD COLUMN "language" text;--> statement-breakpoint
ALTER TABLE "maintenance_defect" ADD CONSTRAINT "maintenance_defect_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_defect" ADD CONSTRAINT "maintenance_defect_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_defect" ADD CONSTRAINT "maintenance_defect_trailer_id_trailer_id_fk" FOREIGN KEY ("trailer_id") REFERENCES "public"."trailer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_defect" ADD CONSTRAINT "maintenance_defect_reported_by_principal_id_fk" FOREIGN KEY ("reported_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_defect" ADD CONSTRAINT "maintenance_defect_maintenance_id_maintenance_record_id_fk" FOREIGN KEY ("maintenance_id") REFERENCES "public"."maintenance_record"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_defect" ADD CONSTRAINT "maintenance_defect_resolved_by_principal_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_defect_ack" ADD CONSTRAINT "maintenance_defect_ack_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_defect_ack" ADD CONSTRAINT "maintenance_defect_ack_defect_id_maintenance_defect_id_fk" FOREIGN KEY ("defect_id") REFERENCES "public"."maintenance_defect"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_defect_ack" ADD CONSTRAINT "maintenance_defect_ack_principal_id_principal_id_fk" FOREIGN KEY ("principal_id") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "maintenance_defect_truck_idx" ON "maintenance_defect" USING btree ("truck_id","status") WHERE "maintenance_defect"."truck_id" is not null;--> statement-breakpoint
CREATE INDEX "maintenance_defect_trailer_idx" ON "maintenance_defect" USING btree ("trailer_id","status") WHERE "maintenance_defect"."trailer_id" is not null;--> statement-breakpoint
CREATE INDEX "maintenance_defect_status_idx" ON "maintenance_defect" USING btree ("tenant_id","status","id");--> statement-breakpoint
CREATE INDEX "maintenance_defect_maintenance_idx" ON "maintenance_defect" USING btree ("maintenance_id") WHERE "maintenance_defect"."maintenance_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "maintenance_defect_ack_once" ON "maintenance_defect_ack" USING btree ("tenant_id","defect_id","principal_id");--> statement-breakpoint
ALTER TABLE "trailer" ADD CONSTRAINT "trailer_added_by_principal_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_defect_id_maintenance_defect_id_fk" FOREIGN KEY ("defect_id") REFERENCES "public"."maintenance_defect"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_link_defect_idx" ON "document_link" USING btree ("defect_id") WHERE "document_link"."defect_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "document_link_once" ON "document_link" USING btree ("document_id",coalesce("load_id", "load_stop_id", "trip_id", "trip_stop_id", "driver_id", "truck_id", "trailer_id", "customer_id", "expense_id", "maintenance_id", "defect_id"));--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_type_known" CHECK ("document"."type" in ('rate_confirmation', 'bol', 'pod', 'lumper_receipt', 'scale_ticket', 'fuel_receipt', 'toll_receipt', 'parking_receipt', 'receipt', 'accessorial', 'invoice_backup', 'permit', 'registration', 'insurance', 'inspection', 'ifta', 'license', 'medical_card', 'manual', 'policy', 'photo', 'other'));--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_one_record" CHECK (num_nonnulls("document_link"."load_id", "document_link"."load_stop_id", "document_link"."trip_id", "document_link"."trip_stop_id", "document_link"."driver_id", "document_link"."truck_id", "document_link"."trailer_id", "document_link"."customer_id", "document_link"."expense_id", "document_link"."maintenance_id", "document_link"."defect_id") = 1);--> statement-breakpoint
ALTER TABLE "principal" ADD CONSTRAINT "principal_distance_unit" CHECK ("principal"."distance_unit" is null or "principal"."distance_unit" in ('mi', 'km'));--> statement-breakpoint
ALTER TABLE "maintenance_defect" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "maintenance_defect" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "maintenance_defect" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "maintenance_defect_ack" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "maintenance_defect_ack" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "maintenance_defect_ack" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))