-- Outbound email and tenant brand (R26, docs/operations/email-and-branding.md).
-- Tenant tables: tenant_id from the connection, forced row-level security.
CREATE TABLE "email_message" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL REFERENCES "tenant"("id"),
	"id" uuid PRIMARY KEY NOT NULL,
	"purpose" text NOT NULL,
	"to_address" text NOT NULL,
	"subject" text NOT NULL,
	"body_text" text,
	"body_html" text,
	"attachments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"headers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"message_id_header" text NOT NULL,
	"transport" text,
	"related_kind" text,
	"related_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	CONSTRAINT "email_message_status_known" CHECK ("email_message"."status" in ('queued', 'sent', 'failed', 'suppressed', 'cancelled')),
	CONSTRAINT "email_message_purpose_known" CHECK ("email_message"."purpose" in ('test', 'tracking.link', 'tracking.update')),
	CONSTRAINT "email_message_related_whole" CHECK (("email_message"."related_kind" is null) = ("email_message"."related_id" is null))
);
--> statement-breakpoint
CREATE TABLE "email_suppression" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"address" text NOT NULL,
	"reason" text NOT NULL,
	"detail" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_suppression_lowercase" CHECK ("email_suppression"."address" = lower("email_suppression"."address"))
);
--> statement-breakpoint
CREATE TABLE "tenant_brand" (
	"tenant_id" uuid PRIMARY KEY DEFAULT ollie_current_tenant() NOT NULL,
	"display_name" text,
	"reply_to" text,
	"logo" "bytea",
	"logo_media_type" text,
	"logo_sha256" text,
	"logo_width" integer,
	"logo_height" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_brand_logo_whole" CHECK (("tenant_brand"."logo" is null) = ("tenant_brand"."logo_media_type" is null)
        and ("tenant_brand"."logo" is null) = ("tenant_brand"."logo_sha256" is null)
        and ("tenant_brand"."logo" is null) = ("tenant_brand"."logo_width" is null)
        and ("tenant_brand"."logo" is null) = ("tenant_brand"."logo_height" is null)),
	CONSTRAINT "tenant_brand_logo_size" CHECK ("tenant_brand"."logo" is null or octet_length("tenant_brand"."logo") <= 524288)
);
--> statement-breakpoint
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_suppression" ADD CONSTRAINT "email_suppression_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_brand" ADD CONSTRAINT "tenant_brand_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "email_message_created_idx" ON "email_message" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "email_message_related_idx" ON "email_message" USING btree ("related_kind","related_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "email_suppression_address" ON "email_suppression" USING btree ("tenant_id","address");--> statement-breakpoint
ALTER TABLE "email_message" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "email_message" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "email_message" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "email_suppression" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "email_suppression" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "email_suppression" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "tenant_brand" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "tenant_brand" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tenant_brand" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
