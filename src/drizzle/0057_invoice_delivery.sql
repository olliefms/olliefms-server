CREATE TABLE "invoice_delivery" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"invoice_id" uuid NOT NULL,
	"rendition_id" uuid NOT NULL,
	"method" text NOT NULL,
	"recipients" text[] DEFAULT '{}'::text[] NOT NULL,
	"packaging" text NOT NULL,
	"document_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"pages" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"files" text[] DEFAULT '{}'::text[] NOT NULL,
	"status" text NOT NULL,
	"failure" text,
	"reference" text,
	"sent_on" date,
	"note" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_delivery_method_known" CHECK ("invoice_delivery"."method" in ('email', 'portal', 'mail', 'none', 'factoring', 'edi')),
	CONSTRAINT "invoice_delivery_status_known" CHECK ("invoice_delivery"."status" in ('queued', 'sent', 'failed', 'recorded'))
);
--> statement-breakpoint
CREATE TABLE "invoice_rendition" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"invoice_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"pdf" "bytea" NOT NULL,
	"sha256" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_rendition_version_positive" CHECK ("invoice_rendition"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE "email_message" DROP CONSTRAINT "email_message_purpose_known";--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "invoice_delivery_method" text;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "invoice_auto_send" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "invoice_attachments" text DEFAULT 'combined' NOT NULL;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "invoice_portal_url" text;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "invoice_portal_notes" text;--> statement-breakpoint
ALTER TABLE "invoice_delivery" ADD CONSTRAINT "invoice_delivery_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_delivery" ADD CONSTRAINT "invoice_delivery_invoice_id_invoice_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_delivery" ADD CONSTRAINT "invoice_delivery_rendition_id_invoice_rendition_id_fk" FOREIGN KEY ("rendition_id") REFERENCES "public"."invoice_rendition"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_delivery" ADD CONSTRAINT "invoice_delivery_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_rendition" ADD CONSTRAINT "invoice_rendition_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_rendition" ADD CONSTRAINT "invoice_rendition_invoice_id_invoice_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoice"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_rendition" ADD CONSTRAINT "invoice_rendition_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invoice_delivery_invoice_idx" ON "invoice_delivery" USING btree ("invoice_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_rendition_version" ON "invoice_rendition" USING btree (tenant_id,"invoice_id","version");--> statement-breakpoint
ALTER TABLE "customer" ADD CONSTRAINT "customer_invoice_delivery_known" CHECK ("customer"."invoice_delivery_method" is null or "customer"."invoice_delivery_method" in ('email', 'portal', 'mail', 'none', 'factoring', 'edi'));--> statement-breakpoint
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_purpose_known" CHECK ("email_message"."purpose" in ('test', 'tracking.link', 'tracking.update', 'tracking.confirm', 'invoice'));--> statement-breakpoint
ALTER TABLE "invoice_rendition" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "invoice_rendition" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "invoice_rendition" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "invoice_delivery" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "invoice_delivery" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "invoice_delivery" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));
