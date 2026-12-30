CREATE TABLE "carrier_lease" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"carrier_id" uuid NOT NULL,
	"number" text,
	"starts_on" date NOT NULL,
	"ends_on" date,
	"agreement_in_cab" boolean DEFAULT false NOT NULL,
	"notes" text,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "carrier_lease_dates" CHECK ("carrier_lease"."ends_on" is null or "carrier_lease"."starts_on" <= "carrier_lease"."ends_on")
);
--> statement-breakpoint
CREATE TABLE "carrier_lease_truck" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"lease_id" uuid NOT NULL,
	"truck_id" uuid NOT NULL,
	"added_on" date NOT NULL,
	"removed_on" date,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "carrier_lease_truck_days" CHECK ("carrier_lease_truck"."removed_on" is null or "carrier_lease_truck"."removed_on" > "carrier_lease_truck"."added_on")
);
--> statement-breakpoint
ALTER TABLE "compliance_record" DROP CONSTRAINT "compliance_record_one_holder";--> statement-breakpoint
ALTER TABLE "document" DROP CONSTRAINT "document_type_known";--> statement-breakpoint
ALTER TABLE "document_link" DROP CONSTRAINT "document_link_one_record";--> statement-breakpoint
DROP INDEX "document_link_once";--> statement-breakpoint
ALTER TABLE "compliance_record" ADD COLUMN "carrier_id" uuid;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "carrier_legal_name" text;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "carrier_scac" text;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "carrier_line1" text;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "carrier_line2" text;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "carrier_city" text;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "carrier_state" text;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "carrier_postal_code" text;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "carrier_country" text;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "carrier_phone" text;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "carrier_email" text;--> statement-breakpoint
ALTER TABLE "document_link" ADD COLUMN "lease_id" uuid;--> statement-breakpoint
ALTER TABLE "carrier_lease" ADD CONSTRAINT "carrier_lease_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_lease" ADD CONSTRAINT "carrier_lease_carrier_id_customer_id_fk" FOREIGN KEY ("carrier_id") REFERENCES "public"."customer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_lease" ADD CONSTRAINT "carrier_lease_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_lease_truck" ADD CONSTRAINT "carrier_lease_truck_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_lease_truck" ADD CONSTRAINT "carrier_lease_truck_lease_id_carrier_lease_id_fk" FOREIGN KEY ("lease_id") REFERENCES "public"."carrier_lease"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_lease_truck" ADD CONSTRAINT "carrier_lease_truck_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carrier_lease_truck" ADD CONSTRAINT "carrier_lease_truck_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "carrier_lease_carrier_idx" ON "carrier_lease" USING btree ("carrier_id");--> statement-breakpoint
CREATE INDEX "carrier_lease_truck_lease_idx" ON "carrier_lease_truck" USING btree ("lease_id");--> statement-breakpoint
CREATE INDEX "carrier_lease_truck_truck_idx" ON "carrier_lease_truck" USING btree ("truck_id");--> statement-breakpoint
ALTER TABLE "compliance_record" ADD CONSTRAINT "compliance_record_carrier_id_customer_id_fk" FOREIGN KEY ("carrier_id") REFERENCES "public"."customer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_lease_id_carrier_lease_id_fk" FOREIGN KEY ("lease_id") REFERENCES "public"."carrier_lease"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "compliance_record_carrier_idx" ON "compliance_record" USING btree ("carrier_id") WHERE "compliance_record"."carrier_id" is not null;--> statement-breakpoint
CREATE INDEX "document_link_lease_idx" ON "document_link" USING btree ("lease_id") WHERE "document_link"."lease_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "document_link_once" ON "document_link" USING btree ("document_id",coalesce("load_id", "load_stop_id", "trip_id", "trip_stop_id", "driver_id", "truck_id", "trailer_id", "customer_id", "expense_id", "maintenance_id", "defect_id", "compliance_record_id", "scale_ticket_id", "facility_tip_id", "lease_id"));--> statement-breakpoint
ALTER TABLE "compliance_record" ADD CONSTRAINT "compliance_record_one_holder" CHECK (num_nonnulls("compliance_record"."truck_id", "compliance_record"."trailer_id", "compliance_record"."driver_id", "compliance_record"."carrier_id") <= 1);--> statement-breakpoint
ALTER TABLE "customer" ADD CONSTRAINT "customer_carrier_address_whole" CHECK (("customer"."carrier_line1" is null) = ("customer"."carrier_city" is null)
        and ("customer"."carrier_line1" is null) = ("customer"."carrier_state" is null)
        and ("customer"."carrier_line1" is null) = ("customer"."carrier_country" is null)
        and ("customer"."carrier_line1" is not null or ("customer"."carrier_line2" is null and "customer"."carrier_postal_code" is null)));--> statement-breakpoint
ALTER TABLE "customer" ADD CONSTRAINT "customer_carrier_scac" CHECK ("customer"."carrier_scac" ~ '^[A-Z]{2,4}$');--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_type_known" CHECK ("document"."type" in ('rate_confirmation', 'bol', 'pod', 'lumper_receipt', 'scale_ticket', 'fuel_receipt', 'toll_receipt', 'parking_receipt', 'receipt', 'accessorial', 'invoice_backup', 'permit', 'registration', 'insurance', 'certificate_of_insurance', 'inspection', 'ifta', 'license', 'medical_card', 'manual', 'policy', 'notice_of_assignment', 'letter_of_release', 'lease_agreement', 'lease_statement', 'photo', 'other'));--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_one_record" CHECK (num_nonnulls("document_link"."load_id", "document_link"."load_stop_id", "document_link"."trip_id", "document_link"."trip_stop_id", "document_link"."driver_id", "document_link"."truck_id", "document_link"."trailer_id", "document_link"."customer_id", "document_link"."expense_id", "document_link"."maintenance_id", "document_link"."defect_id", "document_link"."compliance_record_id", "document_link"."scale_ticket_id", "document_link"."facility_tip_id", "document_link"."lease_id") = 1);--> statement-breakpoint
ALTER TABLE "carrier_lease" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "carrier_lease" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "carrier_lease" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "carrier_lease_truck" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "carrier_lease_truck" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "carrier_lease_truck" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));
