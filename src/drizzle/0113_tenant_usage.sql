CREATE TABLE "tenant_usage" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"day" date NOT NULL,
	"kind" text NOT NULL,
	"amount" bigint NOT NULL,
	CONSTRAINT "tenant_usage_tenant_id_day_kind_pk" PRIMARY KEY("tenant_id","day","kind"),
	CONSTRAINT "tenant_usage_kind_known" CHECK ("tenant_usage"."kind" in ('requests', 'server_ms', 'sent_bytes', 'map_requests', 'address_lookups', 'emails', 'file_bytes', 'database_bytes')),
	CONSTRAINT "tenant_usage_amount" CHECK ("tenant_usage"."amount" >= 0)
);
--> statement-breakpoint
CREATE TABLE "usage_total" (
	"day" date NOT NULL,
	"kind" text NOT NULL,
	"amount" bigint NOT NULL,
	CONSTRAINT "usage_total_day_kind_pk" PRIMARY KEY("day","kind"),
	CONSTRAINT "usage_total_kind_known" CHECK ("usage_total"."kind" in ('requests', 'server_ms', 'sent_bytes', 'map_requests', 'address_lookups', 'emails', 'database_bytes')),
	CONSTRAINT "usage_total_amount" CHECK ("usage_total"."amount" >= 0)
);
--> statement-breakpoint
ALTER TABLE "tenant_usage" ADD CONSTRAINT "tenant_usage_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_usage" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "tenant_usage" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tenant_usage" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
