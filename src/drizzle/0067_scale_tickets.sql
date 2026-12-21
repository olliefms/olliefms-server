-- Scale tickets (SC1 to SC14). Tenant tables: tenant_id from the connection, forced row-level security.
CREATE TABLE "scale_ticket" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"truck_id" uuid NOT NULL,
	"driver_id" uuid,
	"trip_id" uuid,
	"weighed_at" timestamp with time zone NOT NULL,
	"loaded" boolean NOT NULL,
	"scale_kind" text NOT NULL,
	"scale_company" text,
	"scale_number" text,
	"ticket_number" text,
	"city" text,
	"state" text,
	"gross_lbs" integer NOT NULL,
	"reweigh_of_id" uuid,
	"expense_id" uuid,
	"notes" text,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" text,
	"created_by" uuid NOT NULL,
	"on_behalf_of" uuid[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scale_ticket_kind_known" CHECK ("scale_ticket"."scale_kind" in ('public', 'shipper', 'enforcement', 'onboard', 'other')),
	CONSTRAINT "scale_ticket_gross_range" CHECK ("scale_ticket"."gross_lbs" between 1 and 400000),
	CONSTRAINT "scale_ticket_not_own_reweigh" CHECK ("scale_ticket"."reweigh_of_id" is null or "scale_ticket"."reweigh_of_id" <> "scale_ticket"."id"),
	CONSTRAINT "scale_ticket_void_whole" CHECK (("scale_ticket"."voided_at" is null) = ("scale_ticket"."voided_by" is null) and ("scale_ticket"."voided_at" is null) = ("scale_ticket"."void_reason" is null))
);
--> statement-breakpoint
CREATE TABLE "scale_ticket_axle_group" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"scale_ticket_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"kind" text NOT NULL,
	"axles" integer NOT NULL,
	"axles_from" text NOT NULL,
	"weight_lbs" integer NOT NULL,
	"spread_feet" double precision,
	"gap_feet" double precision,
	CONSTRAINT "scale_ticket_axle_group_scale_ticket_id_position_pk" PRIMARY KEY("scale_ticket_id","position"),
	CONSTRAINT "scale_ticket_axle_group_position" CHECK ("scale_ticket_axle_group"."position" between 0 and 7),
	CONSTRAINT "scale_ticket_axle_group_kind_known" CHECK ("scale_ticket_axle_group"."kind" in ('steer', 'drive', 'trailer')),
	CONSTRAINT "scale_ticket_axle_group_axles_from" CHECK ("scale_ticket_axle_group"."axles_from" in ('given', 'truck', 'assumed')),
	CONSTRAINT "scale_ticket_axle_group_axles" CHECK ("scale_ticket_axle_group"."axles" between 1 and 6),
	CONSTRAINT "scale_ticket_axle_group_weight" CHECK ("scale_ticket_axle_group"."weight_lbs" between 1 and 200000),
	CONSTRAINT "scale_ticket_axle_group_spread" CHECK ("scale_ticket_axle_group"."spread_feet" is null or ("scale_ticket_axle_group"."axles" > 1 and "scale_ticket_axle_group"."spread_feet" > 0 and "scale_ticket_axle_group"."spread_feet" <= 60)),
	CONSTRAINT "scale_ticket_axle_group_gap" CHECK ("scale_ticket_axle_group"."gap_feet" is null or ("scale_ticket_axle_group"."position" > 0 and "scale_ticket_axle_group"."gap_feet" > 0 and "scale_ticket_axle_group"."gap_feet" <= 100))
);
--> statement-breakpoint
CREATE TABLE "scale_ticket_trailer" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"scale_ticket_id" uuid NOT NULL,
	"trailer_id" uuid NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "scale_ticket_trailer_scale_ticket_id_position_pk" PRIMARY KEY("scale_ticket_id","position"),
	CONSTRAINT "scale_ticket_trailer_position" CHECK ("scale_ticket_trailer"."position" between 0 and 2)
);
--> statement-breakpoint
ALTER TABLE "document_link" DROP CONSTRAINT "document_link_one_record";--> statement-breakpoint
DROP INDEX "document_link_once";--> statement-breakpoint
ALTER TABLE "document_link" ADD COLUMN "scale_ticket_id" uuid;--> statement-breakpoint
ALTER TABLE "scale_ticket" ADD CONSTRAINT "scale_ticket_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scale_ticket" ADD CONSTRAINT "scale_ticket_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scale_ticket" ADD CONSTRAINT "scale_ticket_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scale_ticket" ADD CONSTRAINT "scale_ticket_expense_id_expense_id_fk" FOREIGN KEY ("expense_id") REFERENCES "public"."expense"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scale_ticket" ADD CONSTRAINT "scale_ticket_voided_by_principal_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scale_ticket" ADD CONSTRAINT "scale_ticket_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scale_ticket" ADD CONSTRAINT "scale_ticket_reweigh_of_id_scale_ticket_id_fk" FOREIGN KEY ("reweigh_of_id") REFERENCES "public"."scale_ticket"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scale_ticket_axle_group" ADD CONSTRAINT "scale_ticket_axle_group_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scale_ticket_axle_group" ADD CONSTRAINT "scale_ticket_axle_group_scale_ticket_id_scale_ticket_id_fk" FOREIGN KEY ("scale_ticket_id") REFERENCES "public"."scale_ticket"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scale_ticket_trailer" ADD CONSTRAINT "scale_ticket_trailer_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scale_ticket_trailer" ADD CONSTRAINT "scale_ticket_trailer_scale_ticket_id_scale_ticket_id_fk" FOREIGN KEY ("scale_ticket_id") REFERENCES "public"."scale_ticket"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scale_ticket_trailer" ADD CONSTRAINT "scale_ticket_trailer_trailer_id_trailer_id_fk" FOREIGN KEY ("trailer_id") REFERENCES "public"."trailer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "scale_ticket_number_live" ON "scale_ticket" USING btree (tenant_id,lower("ticket_number"),lower(coalesce("scale_company", '')),lower(coalesce("scale_number", ''))) WHERE "scale_ticket"."ticket_number" is not null and coalesce("scale_ticket"."scale_company", "scale_ticket"."scale_number") is not null and "scale_ticket"."voided_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "scale_ticket_reweigh_once" ON "scale_ticket" USING btree (tenant_id,"reweigh_of_id") WHERE "scale_ticket"."reweigh_of_id" is not null and "scale_ticket"."voided_at" is null;--> statement-breakpoint
CREATE INDEX "scale_ticket_truck_idx" ON "scale_ticket" USING btree ("truck_id","weighed_at");--> statement-breakpoint
CREATE INDEX "scale_ticket_trip_idx" ON "scale_ticket" USING btree ("trip_id") WHERE "scale_ticket"."trip_id" is not null;--> statement-breakpoint
CREATE INDEX "scale_ticket_driver_idx" ON "scale_ticket" USING btree ("driver_id") WHERE "scale_ticket"."driver_id" is not null;--> statement-breakpoint
CREATE INDEX "scale_ticket_on_behalf_idx" ON "scale_ticket" USING gin ("on_behalf_of");--> statement-breakpoint
CREATE INDEX "scale_ticket_expense_idx" ON "scale_ticket" USING btree ("expense_id") WHERE "scale_ticket"."expense_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "scale_ticket_trailer_once" ON "scale_ticket_trailer" USING btree ("scale_ticket_id","trailer_id");--> statement-breakpoint
CREATE INDEX "scale_ticket_trailer_trailer_idx" ON "scale_ticket_trailer" USING btree ("trailer_id");--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_scale_ticket_id_scale_ticket_id_fk" FOREIGN KEY ("scale_ticket_id") REFERENCES "public"."scale_ticket"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_link_scale_ticket_idx" ON "document_link" USING btree ("scale_ticket_id") WHERE "document_link"."scale_ticket_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "document_link_once" ON "document_link" USING btree ("document_id",coalesce("load_id", "load_stop_id", "trip_id", "trip_stop_id", "driver_id", "truck_id", "trailer_id", "customer_id", "expense_id", "maintenance_id", "defect_id", "compliance_record_id", "scale_ticket_id"));--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_one_record" CHECK (num_nonnulls("document_link"."load_id", "document_link"."load_stop_id", "document_link"."trip_id", "document_link"."trip_stop_id", "document_link"."driver_id", "document_link"."truck_id", "document_link"."trailer_id", "document_link"."customer_id", "document_link"."expense_id", "document_link"."maintenance_id", "document_link"."defect_id", "document_link"."compliance_record_id", "document_link"."scale_ticket_id") = 1);--> statement-breakpoint
ALTER TABLE "scale_ticket" ADD CONSTRAINT "scale_ticket_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scale_ticket" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "scale_ticket" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "scale_ticket" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "scale_ticket_axle_group" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "scale_ticket_axle_group" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "scale_ticket_axle_group" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "scale_ticket_trailer" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "scale_ticket_trailer" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "scale_ticket_trailer" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
