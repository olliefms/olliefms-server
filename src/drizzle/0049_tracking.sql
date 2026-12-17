-- Tenant tables: tenant_id from the connection, forced row-level security.
CREATE TABLE "customer_tracking" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"customer_id" uuid PRIMARY KEY NOT NULL,
	"share_default" boolean DEFAULT false NOT NULL,
	"precise_default" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "customer_tracking_contact" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL REFERENCES "tenant"("id"),
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"label" text NOT NULL,
	"email" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "customer_tracking_contact_kind" CHECK ("customer_tracking_contact"."kind" in ('email', 'link')),
	CONSTRAINT "customer_tracking_contact_email" CHECK (("customer_tracking_contact"."kind" = 'email') = ("customer_tracking_contact"."email" is not null))
);
--> statement-breakpoint
CREATE TABLE "load_tracking" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"load_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"precise" boolean DEFAULT false NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tracking_link" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"load_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"label" text NOT NULL,
	"email" text,
	"token" text NOT NULL,
	"contact_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	"unsubscribed_at" timestamp with time zone,
	"open_count" integer DEFAULT 0 NOT NULL,
	"last_opened_at" timestamp with time zone,
	"last_sent_at" timestamp with time zone,
	CONSTRAINT "tracking_link_kind" CHECK ("tracking_link"."kind" in ('email', 'link')),
	CONSTRAINT "tracking_link_email" CHECK (("tracking_link"."kind" = 'email') = ("tracking_link"."email" is not null)),
	CONSTRAINT "tracking_link_token_format" CHECK ("tracking_link"."token" ~ '^olltr_[A-Za-z0-9_-]{43}$'),
	CONSTRAINT "tracking_link_revoked_whole" CHECK (("tracking_link"."revoked_at" is null) = ("tracking_link"."revoked_by" is null))
);
--> statement-breakpoint
ALTER TABLE "customer_tracking" ADD CONSTRAINT "customer_tracking_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_tracking" ADD CONSTRAINT "customer_tracking_customer_id_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_tracking_contact" ADD CONSTRAINT "customer_tracking_contact_customer_id_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customer"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_tracking_contact" ADD CONSTRAINT "customer_tracking_contact_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load_tracking" ADD CONSTRAINT "load_tracking_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load_tracking" ADD CONSTRAINT "load_tracking_load_id_load_id_fk" FOREIGN KEY ("load_id") REFERENCES "public"."load"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load_tracking" ADD CONSTRAINT "load_tracking_updated_by_principal_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_link" ADD CONSTRAINT "tracking_link_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_link" ADD CONSTRAINT "tracking_link_load_id_load_id_fk" FOREIGN KEY ("load_id") REFERENCES "public"."load"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_link" ADD CONSTRAINT "tracking_link_contact_id_customer_tracking_contact_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."customer_tracking_contact"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_link" ADD CONSTRAINT "tracking_link_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_link" ADD CONSTRAINT "tracking_link_revoked_by_principal_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "customer_tracking_contact_customer_idx" ON "customer_tracking_contact" USING btree ("customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tracking_link_token" ON "tracking_link" USING btree ("tenant_id","token");--> statement-breakpoint
CREATE INDEX "tracking_link_load_idx" ON "tracking_link" USING btree ("load_id");--> statement-breakpoint
ALTER TABLE "customer_tracking" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "customer_tracking" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_tracking" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "customer_tracking_contact" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "customer_tracking_contact" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "customer_tracking_contact" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "load_tracking" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "load_tracking" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "load_tracking" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "tracking_link" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "tracking_link" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tracking_link" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
