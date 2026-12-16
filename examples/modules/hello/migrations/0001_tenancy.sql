-- Tenancy (the core's migration 0046): every table a module makes carries
-- tenant_id, defaulting to the connection's tenant, and the core's row-level
-- security policy, or the server refuses to boot (docs/operations/modules.md).
-- Rows made before tenancy belong to the default tenant.
ALTER TABLE "event_count" ADD COLUMN "tenant_id" uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES public.tenant(id);
--> statement-breakpoint
ALTER TABLE "event_count" ALTER COLUMN "tenant_id" SET DEFAULT public.ollie_current_tenant();
--> statement-breakpoint
ALTER TABLE "event_count" DROP CONSTRAINT "event_count_pkey";
--> statement-breakpoint
ALTER TABLE "event_count" ADD PRIMARY KEY ("tenant_id", "type");
--> statement-breakpoint
ALTER TABLE "greeting" ADD COLUMN "tenant_id" uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001' REFERENCES public.tenant(id);
--> statement-breakpoint
ALTER TABLE "greeting" ALTER COLUMN "tenant_id" SET DEFAULT public.ollie_current_tenant();
--> statement-breakpoint
ALTER TABLE "greeting" DROP CONSTRAINT "greeting_terminal_id_key";
--> statement-breakpoint
ALTER TABLE "greeting" ADD UNIQUE ("tenant_id", "terminal_id");
--> statement-breakpoint
ALTER TABLE "event_count" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "event_count" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "event_count" USING (public.ollie_tenant_visible("tenant_id")) WITH CHECK (public.ollie_tenant_visible("tenant_id"));
--> statement-breakpoint
ALTER TABLE "greeting" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "greeting" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "greeting" USING (public.ollie_tenant_visible("tenant_id")) WITH CHECK (public.ollie_tenant_visible("tenant_id"));
