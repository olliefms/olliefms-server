-- IFTA returns (IF10-IF13). ifta_rate is an instance table: no tenant_id, no row-level security (src/db/migrate.ts INSTANCE_TABLES).
CREATE TABLE "ifta_rate" (
	"quarter" text NOT NULL,
	"jurisdiction" text NOT NULL,
	"fuel_type" text NOT NULL,
	"rate" numeric(8, 4) NOT NULL,
	"surcharge" numeric(8, 4) DEFAULT '0' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ifta_rate_quarter" CHECK ("ifta_rate"."quarter" ~ '^[0-9]{4}-Q[1-4]$'),
	CONSTRAINT "ifta_rate_jurisdiction" CHECK ("ifta_rate"."jurisdiction" ~ '^[A-Z]{2}$'),
	CONSTRAINT "ifta_rate_fuel_type" CHECK ("ifta_rate"."fuel_type" in ('diesel', 'gasoline')),
	CONSTRAINT "ifta_rate_range" CHECK ("ifta_rate"."rate" >= 0 and "ifta_rate"."surcharge" >= 0)
);
--> statement-breakpoint
CREATE TABLE "ifta_return" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"quarter" text NOT NULL,
	"version" integer NOT NULL,
	"filed_on" date NOT NULL,
	"confirmation" text,
	"amount_paid" numeric(12, 2),
	"notes" text,
	"figures" jsonb NOT NULL,
	"keep_until" date NOT NULL,
	"filed_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ifta_return_quarter" CHECK ("ifta_return"."quarter" ~ '^[0-9]{4}-Q[1-4]$'),
	CONSTRAINT "ifta_return_version_range" CHECK ("ifta_return"."version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "expense" DROP CONSTRAINT "expense_category_known";--> statement-breakpoint
ALTER TABLE "ifta_return" ADD CONSTRAINT "ifta_return_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ifta_return" ADD CONSTRAINT "ifta_return_filed_by_principal_id_fk" FOREIGN KEY ("filed_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ifta_rate_once" ON "ifta_rate" USING btree ("quarter","jurisdiction","fuel_type");--> statement-breakpoint
CREATE UNIQUE INDEX "ifta_return_version" ON "ifta_return" USING btree ("tenant_id","quarter","version");--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_category_known" CHECK ("expense"."category" in ('fuel', 'toll', 'scale', 'lumper', 'parking', 'repair', 'parts', 'supplies', 'permit', 'insurance', 'wash', 'fuel_tax', 'other'));--> statement-breakpoint
ALTER TABLE "ifta_return" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "ifta_return" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ifta_return" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
