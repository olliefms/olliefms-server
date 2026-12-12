CREATE TABLE "expense" (
	"id" uuid PRIMARY KEY NOT NULL,
	"category" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"incurred_on" date NOT NULL,
	"incurred_at" timestamp with time zone,
	"vendor" text,
	"notes" text,
	"paid_by" text NOT NULL,
	"payment_ref" text,
	"charge_to" text NOT NULL,
	"billable" boolean DEFAULT false NOT NULL,
	"driver_id" uuid,
	"truck_id" uuid,
	"trailer_id" uuid,
	"trip_id" uuid,
	"load_id" uuid,
	"jurisdiction" text,
	"fuel_type" text,
	"quantity" numeric(10, 3),
	"unit" text,
	"unit_price" numeric(10, 4),
	"odometer" integer,
	"source" text DEFAULT 'manual' NOT NULL,
	"external_ref" text,
	"decision" text,
	"approved_amount" numeric(12, 2),
	"reviewed_at" timestamp with time zone,
	"reviewed_by" uuid,
	"review_note" text,
	"documents_waived_reason" text,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" text,
	"status" text GENERATED ALWAYS AS (case when voided_at is not null then 'voided' when decision is null then 'submitted' else decision end) STORED NOT NULL,
	"submitted_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expense_category_known" CHECK ("expense"."category" in ('fuel', 'toll', 'scale', 'lumper', 'parking', 'repair', 'parts', 'supplies', 'permit', 'wash', 'other')),
	CONSTRAINT "expense_paid_by_known" CHECK ("expense"."paid_by" in ('company', 'driver')),
	CONSTRAINT "expense_charge_to_known" CHECK ("expense"."charge_to" in ('fleet', 'driver')),
	CONSTRAINT "expense_source_known" CHECK ("expense"."source" in ('manual', 'import')),
	CONSTRAINT "expense_fuel_type_known" CHECK ("expense"."fuel_type" is null or "expense"."fuel_type" in ('diesel', 'def', 'reefer', 'gasoline')),
	CONSTRAINT "expense_unit_known" CHECK ("expense"."unit" is null or "expense"."unit" in ('gal', 'l')),
	CONSTRAINT "expense_amount_positive" CHECK ("expense"."amount" > 0),
	CONSTRAINT "expense_quantity_positive" CHECK ("expense"."quantity" is null or "expense"."quantity" > 0),
	CONSTRAINT "expense_unit_price_positive" CHECK ("expense"."unit_price" is null or "expense"."unit_price" > 0),
	CONSTRAINT "expense_odometer_range" CHECK ("expense"."odometer" is null or "expense"."odometer" >= 0),
	CONSTRAINT "expense_quantity_unit" CHECK (("expense"."quantity" is null) = ("expense"."unit" is null)),
	CONSTRAINT "expense_decision_known" CHECK ("expense"."decision" is null or "expense"."decision" in ('approved', 'rejected')),
	CONSTRAINT "expense_approved_amount" CHECK (case when "expense"."decision" = 'approved'
        then "expense"."approved_amount" > 0 and "expense"."approved_amount" <= "expense"."amount"
        else "expense"."approved_amount" is null end),
	CONSTRAINT "expense_review_whole" CHECK (("expense"."decision" is null) = ("expense"."reviewed_at" is null)
        and ("expense"."reviewed_at" is null) = ("expense"."reviewed_by" is null)),
	CONSTRAINT "expense_void_whole" CHECK (("expense"."voided_at" is null) = ("expense"."voided_by" is null)
        and ("expense"."voided_at" is null) = ("expense"."void_reason" is null))
);
--> statement-breakpoint
ALTER TABLE "document_link" DROP CONSTRAINT "document_link_one_record";--> statement-breakpoint
DROP INDEX "document_link_once";--> statement-breakpoint
ALTER TABLE "document_link" ADD COLUMN "expense_id" uuid;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_trailer_id_trailer_id_fk" FOREIGN KEY ("trailer_id") REFERENCES "public"."trailer"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_load_id_load_id_fk" FOREIGN KEY ("load_id") REFERENCES "public"."load"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_reviewed_by_principal_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_voided_by_principal_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_submitted_by_principal_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "expense_status_idx" ON "expense" USING btree ("status","id");--> statement-breakpoint
CREATE INDEX "expense_incurred_on_idx" ON "expense" USING btree ("incurred_on");--> statement-breakpoint
CREATE INDEX "expense_driver_idx" ON "expense" USING btree ("driver_id") WHERE "expense"."driver_id" is not null;--> statement-breakpoint
CREATE INDEX "expense_truck_idx" ON "expense" USING btree ("truck_id") WHERE "expense"."truck_id" is not null;--> statement-breakpoint
CREATE INDEX "expense_trailer_idx" ON "expense" USING btree ("trailer_id") WHERE "expense"."trailer_id" is not null;--> statement-breakpoint
CREATE INDEX "expense_trip_idx" ON "expense" USING btree ("trip_id") WHERE "expense"."trip_id" is not null;--> statement-breakpoint
CREATE INDEX "expense_load_idx" ON "expense" USING btree ("load_id") WHERE "expense"."load_id" is not null;--> statement-breakpoint
CREATE INDEX "expense_submitted_by_idx" ON "expense" USING btree ("submitted_by");--> statement-breakpoint
CREATE UNIQUE INDEX "expense_external_ref_unique" ON "expense" USING btree ("source","external_ref") WHERE "expense"."external_ref" is not null;--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_expense_id_expense_id_fk" FOREIGN KEY ("expense_id") REFERENCES "public"."expense"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_link_expense_idx" ON "document_link" USING btree ("expense_id") WHERE "document_link"."expense_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "document_link_once" ON "document_link" USING btree ("document_id",coalesce("load_id", "load_stop_id", "trip_id", "trip_stop_id", "driver_id", "truck_id", "trailer_id", "customer_id", "expense_id"));--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_one_record" CHECK (num_nonnulls("document_link"."load_id", "document_link"."load_stop_id", "document_link"."trip_id", "document_link"."trip_stop_id", "document_link"."driver_id", "document_link"."truck_id", "document_link"."trailer_id", "document_link"."customer_id", "document_link"."expense_id") = 1);