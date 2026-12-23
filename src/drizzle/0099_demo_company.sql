-- Demo companies: made-up records that anyone with the company's code may look
-- at in the tablet app (docs/operations/demo-company.md). No company that
-- exists becomes one, and nothing changes for them.
SET LOCAL lock_timeout = '30s';--> statement-breakpoint
CREATE TABLE "demo_code" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"code_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"uses" integer DEFAULT 0 NOT NULL,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "demo_code_lifetime" CHECK ("demo_code"."expires_at" > "demo_code"."created_at" and "demo_code"."expires_at" <= "demo_code"."created_at" + interval '367 days')
);
--> statement-breakpoint
CREATE TABLE "demo_truck" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"truck_id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"trailer_id" uuid NOT NULL,
	"trip_id" uuid,
	"facility_ids" uuid[] NOT NULL,
	"device_id" uuid NOT NULL,
	"paired_at" timestamp with time zone NOT NULL,
	"retired_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "tenant" ADD COLUMN "demo" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "demo_truck" ADD CONSTRAINT "demo_truck_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "demo_truck" ADD CONSTRAINT "demo_truck_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "demo_truck" ADD CONSTRAINT "demo_truck_trailer_id_trailer_id_fk" FOREIGN KEY ("trailer_id") REFERENCES "public"."trailer"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "demo_truck" ADD CONSTRAINT "demo_truck_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "demo_truck" ADD CONSTRAINT "demo_truck_device_id_device_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."device"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "demo_code_live" ON "demo_code" USING btree (tenant_id) WHERE "demo_code"."revoked_at" is null;--> statement-breakpoint
ALTER TABLE "tenant" ADD CONSTRAINT "tenant_default_real" CHECK (not "tenant"."demo" or "tenant"."slug" <> 'default');--> statement-breakpoint
ALTER TABLE "demo_code" ADD CONSTRAINT "demo_code_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "demo_code" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "demo_code" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "demo_code" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
ALTER TABLE "demo_truck" ADD CONSTRAINT "demo_truck_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "demo_truck" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "demo_truck" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "demo_truck" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"));--> statement-breakpoint
-- Whether a company is a demo is said once, when it is made.
CREATE FUNCTION tenant_demo_fixed() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'whether a tenant is a demo never changes';
END $$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "tenant_demo_fixed" BEFORE UPDATE ON "tenant"
  FOR EACH ROW WHEN (OLD."demo" IS DISTINCT FROM NEW."demo") EXECUTE FUNCTION tenant_demo_fixed();--> statement-breakpoint
-- And only a demo has a code that works more than once.
CREATE FUNCTION demo_code_demo_only() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public."tenant" WHERE "id" = NEW."tenant_id" AND "demo") THEN
    RAISE EXCEPTION 'only a demo tenant has a demo code';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "demo_code_demo_only" BEFORE INSERT OR UPDATE ON "demo_code"
  FOR EACH ROW EXECUTE FUNCTION demo_code_demo_only();
