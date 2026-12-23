-- Tips drivers leave about facilities (TP1 to TP15). Tenant tables: tenant_id from the connection, forced row-level security.
CREATE TABLE "facility_tip" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"facility_id" uuid NOT NULL,
	"trip_id" uuid,
	"source" text NOT NULL,
	"topic" text NOT NULL,
	"answer" text,
	"text" text,
	"lat" double precision,
	"lng" double precision,
	"basis_at" timestamp with time zone NOT NULL,
	"checked_at" timestamp with time zone,
	"checked_by" uuid,
	"hidden_at" timestamp with time zone,
	"hidden_by" uuid,
	"hidden_reason" text,
	"created_by" uuid NOT NULL,
	"driver_id" uuid,
	"on_behalf_of" uuid[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "facility_tip_source_known" CHECK ("facility_tip"."source" in ('crew', 'office')),
	CONSTRAINT "facility_tip_topic_known" CHECK ("facility_tip"."topic" in ('hazard', 'entrance', 'check_in', 'waiting', 'backing', 'restroom', 'overnight_parking', 'lumper', 'scale', 'safety_gear', 'other')),
	CONSTRAINT "facility_tip_answer_known" CHECK ("facility_tip"."answer" is null or "facility_tip"."answer" in ('on_site', 'nearby', 'none', 'easy', 'tight', 'blind_side', 'inside', 'portable', 'yes', 'ask_first', 'no', 'required', 'optional')),
	CONSTRAINT "facility_tip_says_something" CHECK ("facility_tip"."answer" is not null or "facility_tip"."text" is not null or "facility_tip"."lat" is not null),
	CONSTRAINT "facility_tip_coordinates_paired" CHECK (("facility_tip"."lat" is null) = ("facility_tip"."lng" is null)),
	CONSTRAINT "facility_tip_lat_range" CHECK ("facility_tip"."lat" is null or "facility_tip"."lat" between -90 and 90),
	CONSTRAINT "facility_tip_lng_range" CHECK ("facility_tip"."lng" is null or "facility_tip"."lng" between -180 and 180),
	CONSTRAINT "facility_tip_checked_whole" CHECK (("facility_tip"."checked_at" is null) = ("facility_tip"."checked_by" is null)),
	CONSTRAINT "facility_tip_hidden_whole" CHECK (("facility_tip"."hidden_at" is null) = ("facility_tip"."hidden_by" is null) and ("facility_tip"."hidden_at" is null) = ("facility_tip"."hidden_reason" is null))
);
--> statement-breakpoint
CREATE TABLE "facility_tip_vote" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"tip_id" uuid NOT NULL,
	"trip_id" uuid,
	"verdict" text NOT NULL,
	"note" text,
	"created_by" uuid NOT NULL,
	"driver_id" uuid,
	"on_behalf_of" uuid[],
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "facility_tip_vote_verdict_known" CHECK ("facility_tip_vote"."verdict" in ('confirm', 'outdated'))
);
--> statement-breakpoint
ALTER TABLE "document_link" DROP CONSTRAINT "document_link_one_record";--> statement-breakpoint
DROP INDEX "document_link_once";--> statement-breakpoint
ALTER TABLE "document_link" ADD COLUMN "facility_tip_id" uuid;--> statement-breakpoint
ALTER TABLE "facility" ADD COLUMN "moved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "facility_tip" ADD CONSTRAINT "facility_tip_facility_id_facility_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facility"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_tip" ADD CONSTRAINT "facility_tip_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_tip" ADD CONSTRAINT "facility_tip_checked_by_principal_id_fk" FOREIGN KEY ("checked_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_tip" ADD CONSTRAINT "facility_tip_hidden_by_principal_id_fk" FOREIGN KEY ("hidden_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_tip" ADD CONSTRAINT "facility_tip_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_tip" ADD CONSTRAINT "facility_tip_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_tip_vote" ADD CONSTRAINT "facility_tip_vote_tip_id_facility_tip_id_fk" FOREIGN KEY ("tip_id") REFERENCES "public"."facility_tip"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_tip_vote" ADD CONSTRAINT "facility_tip_vote_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_tip_vote" ADD CONSTRAINT "facility_tip_vote_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_tip_vote" ADD CONSTRAINT "facility_tip_vote_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "facility_tip_facility_idx" ON "facility_tip" USING btree ("facility_id");--> statement-breakpoint
CREATE INDEX "facility_tip_created_by_idx" ON "facility_tip" USING btree ("created_by","created_at");--> statement-breakpoint
CREATE INDEX "facility_tip_vote_tip_idx" ON "facility_tip_vote" USING btree ("tip_id","at");--> statement-breakpoint
CREATE INDEX "facility_tip_vote_created_by_idx" ON "facility_tip_vote" USING btree ("created_by","at");--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_facility_tip_id_facility_tip_id_fk" FOREIGN KEY ("facility_tip_id") REFERENCES "public"."facility_tip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_link_facility_tip_idx" ON "document_link" USING btree ("facility_tip_id") WHERE "document_link"."facility_tip_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "document_link_once" ON "document_link" USING btree ("document_id",coalesce("load_id", "load_stop_id", "trip_id", "trip_stop_id", "driver_id", "truck_id", "trailer_id", "customer_id", "expense_id", "maintenance_id", "defect_id", "compliance_record_id", "scale_ticket_id", "facility_tip_id"));--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_one_record" CHECK (num_nonnulls("document_link"."load_id", "document_link"."load_stop_id", "document_link"."trip_id", "document_link"."trip_stop_id", "document_link"."driver_id", "document_link"."truck_id", "document_link"."trailer_id", "document_link"."customer_id", "document_link"."expense_id", "document_link"."maintenance_id", "document_link"."defect_id", "document_link"."compliance_record_id", "document_link"."scale_ticket_id", "document_link"."facility_tip_id") = 1);--> statement-breakpoint
ALTER TABLE "facility_tip" ADD CONSTRAINT "facility_tip_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_tip" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "facility_tip" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "facility_tip" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "facility_tip_vote" ADD CONSTRAINT "facility_tip_vote_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_tip_vote" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "facility_tip_vote" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "facility_tip_vote" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))