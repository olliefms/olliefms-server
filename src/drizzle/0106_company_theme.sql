CREATE TABLE "tenant_theme" (
	"tenant_id" uuid PRIMARY KEY DEFAULT ollie_current_tenant() NOT NULL,
	"theme" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tenant_theme_file" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"sha256" text NOT NULL,
	"media_type" text NOT NULL,
	"bytes" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_theme_file_media_type" CHECK ("tenant_theme_file"."media_type" in ('image/png', 'image/webp', 'font/woff2')),
	CONSTRAINT "tenant_theme_file_size" CHECK (octet_length("tenant_theme_file"."bytes") between 1 and 524288)
);
--> statement-breakpoint
ALTER TABLE "tenant_theme" ADD CONSTRAINT "tenant_theme_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_theme_file" ADD CONSTRAINT "tenant_theme_file_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_theme_file_sha256" ON "tenant_theme_file" USING btree ("sha256","tenant_id");--> statement-breakpoint
ALTER TABLE "tenant_theme" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "tenant_theme" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tenant_theme" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "tenant_theme_file" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "tenant_theme_file" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tenant_theme_file" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));
