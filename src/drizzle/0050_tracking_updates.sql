-- Tenant tables: tenant_id from the connection, forced row-level security.
CREATE TABLE "tracking_snapshot" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"load_id" uuid PRIMARY KEY NOT NULL,
	"snapshot" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tracking_update" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL REFERENCES "tenant"("id"),
	"id" bigserial PRIMARY KEY NOT NULL,
	"load_id" uuid NOT NULL,
	"type" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tracking_update_type" CHECK ("tracking_update"."type" in ('dispatched', 'arrived', 'departed', 'eta_changed', 'check_call', 'delivered', 'cancelled', 'position'))
);
--> statement-breakpoint
CREATE TABLE "tracking_webhook" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL REFERENCES "tenant"("id"),
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"url" text NOT NULL,
	"description" text,
	"types" text[],
	"position_minutes" integer,
	"secret" text NOT NULL,
	"previous_secret" text,
	"previous_expires_at" timestamp with time zone,
	"status" text DEFAULT 'active' NOT NULL,
	"disabled_reason" text,
	"disabled_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"failed_in_row" integer DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "tracking_webhook_status" CHECK ("tracking_webhook"."status" in ('active', 'disabled')),
	CONSTRAINT "tracking_webhook_position_minutes" CHECK ("tracking_webhook"."position_minutes" is null or "tracking_webhook"."position_minutes" in (15, 30, 60, 120, 240))
);
--> statement-breakpoint
CREATE TABLE "tracking_webhook_delivery" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"webhook_id" uuid NOT NULL,
	"load_id" uuid NOT NULL,
	"type" text NOT NULL,
	"key" text NOT NULL,
	"body" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_status_code" integer,
	"last_latency_ms" integer,
	"last_error" text,
	"response_snippet" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "tracking_webhook_delivery_status" CHECK ("tracking_webhook_delivery"."status" in ('pending', 'succeeded', 'failed', 'skipped'))
);
--> statement-breakpoint
ALTER TABLE "tracking_link" ADD COLUMN "update_types" text[];--> statement-breakpoint
ALTER TABLE "tracking_link" ADD COLUMN "position_minutes" integer;--> statement-breakpoint
ALTER TABLE "tracking_link" ADD COLUMN "updates_through" bigint;--> statement-breakpoint
ALTER TABLE "tracking_link" ADD COLUMN "last_update_email_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tracking_link" ADD COLUMN "last_position_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tracking_link" ADD COLUMN "webhook_id" uuid;--> statement-breakpoint
ALTER TABLE "tracking_snapshot" ADD CONSTRAINT "tracking_snapshot_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_snapshot" ADD CONSTRAINT "tracking_snapshot_load_id_load_id_fk" FOREIGN KEY ("load_id") REFERENCES "public"."load"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_update" ADD CONSTRAINT "tracking_update_load_id_load_id_fk" FOREIGN KEY ("load_id") REFERENCES "public"."load"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_webhook" ADD CONSTRAINT "tracking_webhook_customer_id_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_webhook" ADD CONSTRAINT "tracking_webhook_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_webhook_delivery" ADD CONSTRAINT "tracking_webhook_delivery_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_webhook_delivery" ADD CONSTRAINT "tracking_webhook_delivery_webhook_id_tracking_webhook_id_fk" FOREIGN KEY ("webhook_id") REFERENCES "public"."tracking_webhook"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tracking_update_load_idx" ON "tracking_update" USING btree ("load_id","id");--> statement-breakpoint
CREATE INDEX "tracking_update_created_idx" ON "tracking_update" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "tracking_webhook_customer_idx" ON "tracking_webhook" USING btree ("customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tracking_webhook_delivery_once" ON "tracking_webhook_delivery" USING btree ("tenant_id","webhook_id","key");--> statement-breakpoint
CREATE INDEX "tracking_webhook_delivery_list_idx" ON "tracking_webhook_delivery" USING btree ("webhook_id","created_at");--> statement-breakpoint
CREATE INDEX "tracking_webhook_delivery_position_idx" ON "tracking_webhook_delivery" USING btree ("webhook_id","load_id","type","created_at");--> statement-breakpoint
CREATE INDEX "tracking_webhook_delivery_created_idx" ON "tracking_webhook_delivery" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "tracking_link" ADD CONSTRAINT "tracking_link_position_minutes" CHECK ("tracking_link"."position_minutes" is null or ("tracking_link"."kind" = 'email' and "tracking_link"."position_minutes" in (120, 240)));--> statement-breakpoint
ALTER TABLE "tracking_snapshot" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "tracking_snapshot" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tracking_snapshot" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "tracking_update" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "tracking_update" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tracking_update" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "tracking_webhook" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "tracking_webhook" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tracking_webhook" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "tracking_webhook_delivery" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "tracking_webhook_delivery" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tracking_webhook_delivery" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
