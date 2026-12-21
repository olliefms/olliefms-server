-- Tenant tables: tenant_id from the connection, forced row-level security.
CREATE TABLE "compliance_coverage" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"record_id" uuid NOT NULL,
	"type" text NOT NULL,
	"limit_amount" numeric(14, 2),
	"aggregate_amount" numeric(14, 2),
	"deductible" numeric(14, 2),
	"position" integer NOT NULL,
	CONSTRAINT "compliance_coverage_type_known" CHECK ("compliance_coverage"."type" in ('auto_liability', 'motor_truck_cargo', 'physical_damage', 'general_liability', 'workers_comp', 'occupational_accident', 'non_trucking_liability', 'bobtail', 'trailer_interchange', 'reefer_breakdown', 'umbrella', 'other')),
	CONSTRAINT "compliance_coverage_amounts" CHECK (coalesce("compliance_coverage"."limit_amount", 0) >= 0 and coalesce("compliance_coverage"."aggregate_amount", 0) >= 0 and coalesce("compliance_coverage"."deductible", 0) >= 0)
);
--> statement-breakpoint
CREATE TABLE "compliance_record" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"type" text NOT NULL,
	"name" text,
	"number" text,
	"issuer" text,
	"jurisdictions" text[] DEFAULT '{}'::text[] NOT NULL,
	"truck_id" uuid,
	"trailer_id" uuid,
	"driver_id" uuid,
	"trip_id" uuid,
	"valid_from" date,
	"expires_on" date,
	"carry_in_cab" boolean NOT NULL,
	"enforcement" text NOT NULL,
	"renewed_from_id" uuid,
	"named_insured" text,
	"agent_name" text,
	"agent_email" text,
	"agent_phone" text,
	"premium" numeric(12, 2),
	"fmcsa_filing" boolean,
	"notes" text,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "compliance_record_kind_known" CHECK ("compliance_record"."kind" in ('permit', 'filing', 'insurance')),
	CONSTRAINT "compliance_record_type_known" CHECK ("compliance_record"."type" in ('oversize_overweight', 'trip_permit', 'fuel_permit', 'ny_hut', 'kyu', 'nm_wdt', 'or_weight_mile', 'ct_huf', 'carb_clean_truck_check', 'intrastate_authority', 'port_access', 'twic', 'other', 'ucr', 'ifta_license', 'irp_cab_card', 'hvut_2290', 'hazmat_registration', 'scac', 'auto_liability', 'motor_truck_cargo', 'physical_damage', 'general_liability', 'workers_comp', 'occupational_accident', 'non_trucking_liability', 'bobtail', 'trailer_interchange', 'reefer_breakdown', 'umbrella')),
	CONSTRAINT "compliance_record_enforcement_known" CHECK ("compliance_record"."enforcement" in ('block', 'warn')),
	CONSTRAINT "compliance_record_one_holder" CHECK (num_nonnulls("compliance_record"."truck_id", "compliance_record"."trailer_id", "compliance_record"."driver_id") <= 1),
	CONSTRAINT "compliance_record_dates" CHECK ("compliance_record"."valid_from" is null or "compliance_record"."expires_on" is null or "compliance_record"."valid_from" <= "compliance_record"."expires_on"),
	CONSTRAINT "compliance_record_other_named" CHECK ("compliance_record"."type" <> 'other' or "compliance_record"."name" is not null),
	CONSTRAINT "compliance_record_insurance_only" CHECK ("compliance_record"."kind" = 'insurance' or num_nonnulls("compliance_record"."named_insured", "compliance_record"."agent_name", "compliance_record"."agent_email", "compliance_record"."agent_phone", "compliance_record"."premium", "compliance_record"."fmcsa_filing") = 0),
	CONSTRAINT "compliance_record_premium" CHECK ("compliance_record"."premium" is null or "compliance_record"."premium" >= 0)
);
--> statement-breakpoint
ALTER TABLE "document_link" DROP CONSTRAINT "document_link_one_record";--> statement-breakpoint
ALTER TABLE "expense" DROP CONSTRAINT "expense_category_known";--> statement-breakpoint
DROP INDEX "document_link_once";--> statement-breakpoint
ALTER TABLE "document_link" ADD COLUMN "compliance_record_id" uuid;--> statement-breakpoint
ALTER TABLE "compliance_coverage" ADD CONSTRAINT "compliance_coverage_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_coverage" ADD CONSTRAINT "compliance_coverage_record_id_compliance_record_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."compliance_record"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_record" ADD CONSTRAINT "compliance_record_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_record" ADD CONSTRAINT "compliance_record_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_record" ADD CONSTRAINT "compliance_record_trailer_id_trailer_id_fk" FOREIGN KEY ("trailer_id") REFERENCES "public"."trailer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_record" ADD CONSTRAINT "compliance_record_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_record" ADD CONSTRAINT "compliance_record_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_record" ADD CONSTRAINT "compliance_record_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_record" ADD CONSTRAINT "compliance_record_renewed_from_id_compliance_record_id_fk" FOREIGN KEY ("renewed_from_id") REFERENCES "public"."compliance_record"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "compliance_coverage_type" ON "compliance_coverage" USING btree ("tenant_id","record_id","type");--> statement-breakpoint
CREATE UNIQUE INDEX "compliance_record_renewed_once" ON "compliance_record" USING btree ("tenant_id","renewed_from_id") WHERE "compliance_record"."renewed_from_id" is not null and "compliance_record"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "compliance_record_expires_idx" ON "compliance_record" USING btree ("tenant_id","expires_on");--> statement-breakpoint
CREATE INDEX "compliance_record_truck_idx" ON "compliance_record" USING btree ("truck_id") WHERE "compliance_record"."truck_id" is not null;--> statement-breakpoint
CREATE INDEX "compliance_record_trailer_idx" ON "compliance_record" USING btree ("trailer_id") WHERE "compliance_record"."trailer_id" is not null;--> statement-breakpoint
CREATE INDEX "compliance_record_driver_idx" ON "compliance_record" USING btree ("driver_id") WHERE "compliance_record"."driver_id" is not null;--> statement-breakpoint
CREATE INDEX "compliance_record_trip_idx" ON "compliance_record" USING btree ("trip_id") WHERE "compliance_record"."trip_id" is not null;--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_compliance_record_id_compliance_record_id_fk" FOREIGN KEY ("compliance_record_id") REFERENCES "public"."compliance_record"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_link_compliance_record_idx" ON "document_link" USING btree ("compliance_record_id") WHERE "document_link"."compliance_record_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "document_link_once" ON "document_link" USING btree ("document_id",coalesce("load_id", "load_stop_id", "trip_id", "trip_stop_id", "driver_id", "truck_id", "trailer_id", "customer_id", "expense_id", "maintenance_id", "defect_id", "compliance_record_id"));--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_one_record" CHECK (num_nonnulls("document_link"."load_id", "document_link"."load_stop_id", "document_link"."trip_id", "document_link"."trip_stop_id", "document_link"."driver_id", "document_link"."truck_id", "document_link"."trailer_id", "document_link"."customer_id", "document_link"."expense_id", "document_link"."maintenance_id", "document_link"."defect_id", "document_link"."compliance_record_id") = 1);--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_category_known" CHECK ("expense"."category" in ('fuel', 'toll', 'scale', 'lumper', 'parking', 'repair', 'parts', 'supplies', 'permit', 'insurance', 'wash', 'other'));--> statement-breakpoint
ALTER TABLE "compliance_record" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "compliance_record" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "compliance_record" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "compliance_coverage" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "compliance_coverage" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "compliance_coverage" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
