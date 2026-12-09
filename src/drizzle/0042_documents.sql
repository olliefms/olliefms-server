CREATE TABLE "blob" (
	"sha256" text PRIMARY KEY NOT NULL,
	"size" bigint NOT NULL,
	"media_type" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "blob_sha256_hex" CHECK ("blob"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "blob_size_positive" CHECK ("blob"."size" > 0),
	CONSTRAINT "blob_media_type_known" CHECK ("blob"."media_type" in ('application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/webp', 'image/tiff'))
);
--> statement-breakpoint
CREATE TABLE "document" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"title" text,
	"notes" text,
	"expires_on" date,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"uploaded_by" uuid NOT NULL,
	"on_behalf_of" uuid[],
	"archived_at" timestamp with time zone,
	"archived_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_type_known" CHECK ("document"."type" in ('rate_confirmation', 'bol', 'pod', 'lumper_receipt', 'scale_ticket', 'fuel_receipt', 'toll_receipt', 'parking_receipt', 'receipt', 'accessorial', 'invoice_backup', 'permit', 'registration', 'insurance', 'inspection', 'ifta', 'license', 'medical_card', 'manual', 'policy', 'other')),
	CONSTRAINT "document_archived_together" CHECK (("document"."archived_at" is null) = ("document"."archived_by" is null))
);
--> statement-breakpoint
CREATE TABLE "document_access" (
	"id" uuid PRIMARY KEY NOT NULL,
	"document_id" uuid NOT NULL,
	"page" integer NOT NULL,
	"principal_id" uuid NOT NULL,
	"via" text NOT NULL,
	"accessed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_access_via_known" CHECK ("document_access"."via" in ('bearer', 'link'))
);
--> statement-breakpoint
CREATE TABLE "document_audience" (
	"id" uuid PRIMARY KEY NOT NULL,
	"document_id" uuid NOT NULL,
	"all_drivers" boolean DEFAULT false NOT NULL,
	"driver_id" uuid,
	"terminal_id" uuid,
	"truck_id" uuid,
	"trailer_id" uuid,
	CONSTRAINT "document_audience_one" CHECK (num_nonnulls("document_audience"."driver_id", "document_audience"."terminal_id", "document_audience"."truck_id", "document_audience"."trailer_id") + (case when "document_audience"."all_drivers" then 1 else 0 end) = 1)
);
--> statement-breakpoint
CREATE TABLE "document_link" (
	"id" uuid PRIMARY KEY NOT NULL,
	"document_id" uuid NOT NULL,
	"load_id" uuid,
	"load_stop_id" uuid,
	"trip_id" uuid,
	"trip_stop_id" uuid,
	"driver_id" uuid,
	"truck_id" uuid,
	"trailer_id" uuid,
	"customer_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_link_one_record" CHECK (num_nonnulls("document_link"."load_id", "document_link"."load_stop_id", "document_link"."trip_id", "document_link"."trip_stop_id", "document_link"."driver_id", "document_link"."truck_id", "document_link"."trailer_id", "document_link"."customer_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "document_page" (
	"id" uuid PRIMARY KEY NOT NULL,
	"document_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"sha256" text NOT NULL,
	"filename" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_page_position_range" CHECK ("document_page"."position" >= 1)
);
--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "required_documents" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "pod_from_bol" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "invoice" ADD COLUMN "documents_waived_reason" text;--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_uploaded_by_principal_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_archived_by_principal_id_fk" FOREIGN KEY ("archived_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_access" ADD CONSTRAINT "document_access_document_id_document_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."document"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_access" ADD CONSTRAINT "document_access_principal_id_principal_id_fk" FOREIGN KEY ("principal_id") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_audience" ADD CONSTRAINT "document_audience_document_id_document_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."document"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_audience" ADD CONSTRAINT "document_audience_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_audience" ADD CONSTRAINT "document_audience_terminal_id_terminal_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminal"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_audience" ADD CONSTRAINT "document_audience_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_audience" ADD CONSTRAINT "document_audience_trailer_id_trailer_id_fk" FOREIGN KEY ("trailer_id") REFERENCES "public"."trailer"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_document_id_document_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."document"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_load_id_load_id_fk" FOREIGN KEY ("load_id") REFERENCES "public"."load"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_load_stop_id_load_stop_id_fk" FOREIGN KEY ("load_stop_id") REFERENCES "public"."load_stop"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_trip_stop_id_trip_stop_id_fk" FOREIGN KEY ("trip_stop_id") REFERENCES "public"."trip_stop"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_trailer_id_trailer_id_fk" FOREIGN KEY ("trailer_id") REFERENCES "public"."trailer"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_link" ADD CONSTRAINT "document_link_customer_id_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customer"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_page" ADD CONSTRAINT "document_page_document_id_document_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."document"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_page" ADD CONSTRAINT "document_page_sha256_blob_sha256_fk" FOREIGN KEY ("sha256") REFERENCES "public"."blob"("sha256") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_type_idx" ON "document" USING btree ("type");--> statement-breakpoint
CREATE INDEX "document_uploaded_by_idx" ON "document" USING btree ("uploaded_by");--> statement-breakpoint
CREATE INDEX "document_access_document_idx" ON "document_access" USING btree ("document_id","accessed_at");--> statement-breakpoint
CREATE INDEX "document_access_at_idx" ON "document_access" USING btree ("accessed_at");--> statement-breakpoint
CREATE INDEX "document_audience_document_idx" ON "document_audience" USING btree ("document_id");--> statement-breakpoint
CREATE UNIQUE INDEX "document_audience_once" ON "document_audience" USING btree ("document_id",coalesce("driver_id", "terminal_id", "truck_id", "trailer_id"));--> statement-breakpoint
CREATE UNIQUE INDEX "document_audience_all_once" ON "document_audience" USING btree ("document_id") WHERE "document_audience"."all_drivers";--> statement-breakpoint
CREATE INDEX "document_link_document_idx" ON "document_link" USING btree ("document_id");--> statement-breakpoint
CREATE INDEX "document_link_load_idx" ON "document_link" USING btree ("load_id") WHERE "document_link"."load_id" is not null;--> statement-breakpoint
CREATE INDEX "document_link_load_stop_idx" ON "document_link" USING btree ("load_stop_id") WHERE "document_link"."load_stop_id" is not null;--> statement-breakpoint
CREATE INDEX "document_link_trip_idx" ON "document_link" USING btree ("trip_id") WHERE "document_link"."trip_id" is not null;--> statement-breakpoint
CREATE INDEX "document_link_trip_stop_idx" ON "document_link" USING btree ("trip_stop_id") WHERE "document_link"."trip_stop_id" is not null;--> statement-breakpoint
CREATE INDEX "document_link_driver_idx" ON "document_link" USING btree ("driver_id") WHERE "document_link"."driver_id" is not null;--> statement-breakpoint
CREATE INDEX "document_link_truck_idx" ON "document_link" USING btree ("truck_id") WHERE "document_link"."truck_id" is not null;--> statement-breakpoint
CREATE INDEX "document_link_trailer_idx" ON "document_link" USING btree ("trailer_id") WHERE "document_link"."trailer_id" is not null;--> statement-breakpoint
CREATE INDEX "document_link_customer_idx" ON "document_link" USING btree ("customer_id") WHERE "document_link"."customer_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "document_link_once" ON "document_link" USING btree ("document_id",coalesce("load_id", "load_stop_id", "trip_id", "trip_stop_id", "driver_id", "truck_id", "trailer_id", "customer_id"));--> statement-breakpoint
CREATE UNIQUE INDEX "document_page_position" ON "document_page" USING btree ("document_id","position");--> statement-breakpoint
CREATE INDEX "document_page_sha256_idx" ON "document_page" USING btree ("sha256");