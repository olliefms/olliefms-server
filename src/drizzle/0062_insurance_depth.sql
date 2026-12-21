CREATE TABLE "compliance_schedule" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"record_id" uuid NOT NULL,
	"truck_id" uuid,
	"trailer_id" uuid,
	"driver_id" uuid,
	"stated_value" numeric(12, 2),
	"added_on" date NOT NULL,
	"removed_on" date,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "compliance_schedule_one_holder" CHECK (num_nonnulls("compliance_schedule"."truck_id", "compliance_schedule"."trailer_id", "compliance_schedule"."driver_id") = 1),
	CONSTRAINT "compliance_schedule_dates" CHECK ("compliance_schedule"."removed_on" is null or "compliance_schedule"."removed_on" > "compliance_schedule"."added_on"),
	CONSTRAINT "compliance_schedule_value" CHECK ("compliance_schedule"."stated_value" is null or ("compliance_schedule"."stated_value" >= 0 and "compliance_schedule"."driver_id" is null))
);
--> statement-breakpoint
CREATE TABLE "customer_insurance_requirement" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"type" text NOT NULL,
	"min_limit" numeric(14, 2),
	"additional_insured" boolean DEFAULT false NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "customer_insurance_requirement_type_known" CHECK ("customer_insurance_requirement"."type" in ('auto_liability', 'motor_truck_cargo', 'physical_damage', 'general_liability', 'workers_comp', 'occupational_accident', 'non_trucking_liability', 'bobtail', 'trailer_interchange', 'reefer_breakdown', 'umbrella', 'other')),
	CONSTRAINT "customer_insurance_requirement_limit" CHECK ("customer_insurance_requirement"."min_limit" is null or "customer_insurance_requirement"."min_limit" >= 0)
);
--> statement-breakpoint
ALTER TABLE "compliance_record" DROP CONSTRAINT "compliance_record_insurance_only";--> statement-breakpoint
ALTER TABLE "document" DROP CONSTRAINT "document_type_known";--> statement-breakpoint
ALTER TABLE "email_message" DROP CONSTRAINT "email_message_purpose_known";--> statement-breakpoint
ALTER TABLE "compliance_record" ADD COLUMN "schedules_units" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "compliance_record" ADD COLUMN "schedules_drivers" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "load" ADD COLUMN "cargo_value" numeric(12, 2);--> statement-breakpoint
ALTER TABLE "load" ADD COLUMN "hazmat" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "compliance_schedule" ADD CONSTRAINT "compliance_schedule_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_schedule" ADD CONSTRAINT "compliance_schedule_record_id_compliance_record_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."compliance_record"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_schedule" ADD CONSTRAINT "compliance_schedule_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_schedule" ADD CONSTRAINT "compliance_schedule_trailer_id_trailer_id_fk" FOREIGN KEY ("trailer_id") REFERENCES "public"."trailer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_schedule" ADD CONSTRAINT "compliance_schedule_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_schedule" ADD CONSTRAINT "compliance_schedule_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_insurance_requirement" ADD CONSTRAINT "customer_insurance_requirement_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_insurance_requirement" ADD CONSTRAINT "customer_insurance_requirement_customer_id_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customer"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "compliance_schedule_record_idx" ON "compliance_schedule" USING btree ("record_id");--> statement-breakpoint
CREATE UNIQUE INDEX "compliance_schedule_once" ON "compliance_schedule" USING btree ("tenant_id","record_id",coalesce("truck_id", "trailer_id", "driver_id")) WHERE "compliance_schedule"."removed_on" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "customer_insurance_requirement_type" ON "customer_insurance_requirement" USING btree ("tenant_id","customer_id","type");--> statement-breakpoint
ALTER TABLE "compliance_record" ADD CONSTRAINT "compliance_record_insurance_only" CHECK ("compliance_record"."kind" = 'insurance' or (num_nonnulls("compliance_record"."named_insured", "compliance_record"."agent_name", "compliance_record"."agent_email", "compliance_record"."agent_phone", "compliance_record"."premium", "compliance_record"."fmcsa_filing") = 0 and not "compliance_record"."schedules_units" and not "compliance_record"."schedules_drivers"));--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_type_known" CHECK ("document"."type" in ('rate_confirmation', 'bol', 'pod', 'lumper_receipt', 'scale_ticket', 'fuel_receipt', 'toll_receipt', 'parking_receipt', 'receipt', 'accessorial', 'invoice_backup', 'permit', 'registration', 'insurance', 'certificate_of_insurance', 'inspection', 'ifta', 'license', 'medical_card', 'manual', 'policy', 'notice_of_assignment', 'letter_of_release', 'photo', 'other'));--> statement-breakpoint
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_purpose_known" CHECK ("email_message"."purpose" in ('test', 'tracking.link', 'tracking.update', 'tracking.confirm', 'invoice', 'statement', 'factoring', 'certificate'));--> statement-breakpoint
ALTER TABLE "load" ADD CONSTRAINT "load_cargo_value_range" CHECK ("load"."cargo_value" >= 0);--> statement-breakpoint
ALTER TABLE "compliance_schedule" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "compliance_schedule" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "compliance_schedule" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "customer_insurance_requirement" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "customer_insurance_requirement" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_insurance_requirement" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
