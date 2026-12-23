-- Driver vehicle inspection reports (IR1 to IR16). Tenant tables: tenant_id from the connection, forced row-level security.
CREATE TABLE "inspection_defect" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"unit_id" uuid NOT NULL,
	"defect_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"item_key" text,
	"item_label" text,
	"unsafe" boolean NOT NULL,
	"seen_again" boolean NOT NULL,
	"note" text,
	CONSTRAINT "inspection_defect_pk" PRIMARY KEY("unit_id","defect_id")
);
--> statement-breakpoint
CREATE TABLE "inspection_report" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"submission_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"truck_id" uuid NOT NULL,
	"started_at" timestamp with time zone,
	"inspected_at" timestamp with time zone NOT NULL,
	"odometer" integer,
	"notes" text,
	"driver_id" uuid NOT NULL,
	"signed_name" text NOT NULL,
	"signed_by" uuid NOT NULL,
	"via_tablet" boolean NOT NULL,
	"statement" text NOT NULL,
	"driver_ids" uuid[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inspection_report_kind_known" CHECK ("inspection_report"."kind" in ('pre_trip', 'post_trip')),
	CONSTRAINT "inspection_report_odometer" CHECK ("inspection_report"."odometer" is null or "inspection_report"."odometer" >= 0),
	CONSTRAINT "inspection_report_order" CHECK ("inspection_report"."started_at" is null or "inspection_report"."started_at" <= "inspection_report"."inspected_at")
);
--> statement-breakpoint
CREATE TABLE "inspection_review" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"unit_id" uuid NOT NULL,
	"driver_id" uuid NOT NULL,
	"signed_name" text NOT NULL,
	"signed_by" uuid NOT NULL,
	"via_tablet" boolean NOT NULL,
	"statement" text NOT NULL,
	"reviewed_at" timestamp with time zone NOT NULL,
	"defects" jsonb NOT NULL,
	"certified" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inspection_unit" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"report_id" uuid NOT NULL,
	"truck_id" uuid,
	"trailer_id" uuid,
	"position" integer NOT NULL,
	"unit_number" text NOT NULL,
	"plate" text,
	"plate_state" text,
	"items" jsonb NOT NULL,
	CONSTRAINT "inspection_unit_one" CHECK (num_nonnulls("inspection_unit"."truck_id", "inspection_unit"."trailer_id") = 1)
);
--> statement-breakpoint
ALTER TABLE "maintenance_defect" ADD COLUMN "repeat_of_id" uuid;--> statement-breakpoint
ALTER TABLE "inspection_defect" ADD CONSTRAINT "inspection_defect_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspection_defect" ADD CONSTRAINT "inspection_defect_unit_id_inspection_unit_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."inspection_unit"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspection_defect" ADD CONSTRAINT "inspection_defect_defect_id_maintenance_defect_id_fk" FOREIGN KEY ("defect_id") REFERENCES "public"."maintenance_defect"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspection_report" ADD CONSTRAINT "inspection_report_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspection_report" ADD CONSTRAINT "inspection_report_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspection_report" ADD CONSTRAINT "inspection_report_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspection_report" ADD CONSTRAINT "inspection_report_signed_by_principal_id_fk" FOREIGN KEY ("signed_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspection_review" ADD CONSTRAINT "inspection_review_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspection_review" ADD CONSTRAINT "inspection_review_unit_id_inspection_unit_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."inspection_unit"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspection_review" ADD CONSTRAINT "inspection_review_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspection_review" ADD CONSTRAINT "inspection_review_signed_by_principal_id_fk" FOREIGN KEY ("signed_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspection_unit" ADD CONSTRAINT "inspection_unit_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspection_unit" ADD CONSTRAINT "inspection_unit_report_id_inspection_report_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."inspection_report"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspection_unit" ADD CONSTRAINT "inspection_unit_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspection_unit" ADD CONSTRAINT "inspection_unit_trailer_id_trailer_id_fk" FOREIGN KEY ("trailer_id") REFERENCES "public"."trailer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "inspection_defect_defect_idx" ON "inspection_defect" USING btree ("defect_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inspection_report_submission" ON "inspection_report" USING btree ("tenant_id","signed_by","submission_id");--> statement-breakpoint
CREATE INDEX "inspection_report_truck_idx" ON "inspection_report" USING btree ("truck_id","inspected_at");--> statement-breakpoint
CREATE INDEX "inspection_report_driver_idx" ON "inspection_report" USING btree ("driver_id","inspected_at");--> statement-breakpoint
CREATE INDEX "inspection_review_unit_idx" ON "inspection_review" USING btree ("unit_id","reviewed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "inspection_unit_position" ON "inspection_unit" USING btree ("report_id","position");--> statement-breakpoint
CREATE INDEX "inspection_unit_truck_idx" ON "inspection_unit" USING btree ("truck_id") WHERE "inspection_unit"."truck_id" is not null;--> statement-breakpoint
CREATE INDEX "inspection_unit_trailer_idx" ON "inspection_unit" USING btree ("trailer_id") WHERE "inspection_unit"."trailer_id" is not null;--> statement-breakpoint
ALTER TABLE "maintenance_defect" ADD CONSTRAINT "maintenance_defect_repeat_of_id_maintenance_defect_id_fk" FOREIGN KEY ("repeat_of_id") REFERENCES "public"."maintenance_defect"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inspection_report" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "inspection_report" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "inspection_report" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "inspection_unit" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "inspection_unit" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "inspection_unit" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "inspection_defect" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "inspection_defect" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "inspection_defect" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "inspection_review" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "inspection_review" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "inspection_review" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))