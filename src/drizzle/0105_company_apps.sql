CREATE TABLE "company_session_apps" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"session_id" uuid PRIMARY KEY NOT NULL,
	"config_id" uuid NOT NULL,
	"apps" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "company_sign_in" ADD COLUMN "apps_scope" text;--> statement-breakpoint
ALTER TABLE "company_sign_in_attempt" ADD COLUMN "apps_asked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "company_sign_in_attempt" ADD COLUMN "apps" jsonb;--> statement-breakpoint
ALTER TABLE "company_session_apps" ADD CONSTRAINT "company_session_apps_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."session"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_session_apps" ADD CONSTRAINT "company_session_apps_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_session_apps" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "company_session_apps" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "company_session_apps" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));
