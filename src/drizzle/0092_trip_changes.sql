CREATE TABLE "trip_plan" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"trip_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"plan" jsonb NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "trip_plan_trip_id_version_pk" PRIMARY KEY("trip_id","version"),
	CONSTRAINT "trip_plan_version_range" CHECK ("trip_plan"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "trip_plan_driver" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"trip_id" uuid NOT NULL,
	"driver_id" uuid NOT NULL,
	"known_version" integer NOT NULL,
	"confirmed_version" integer,
	"confirmed_at" timestamp with time zone,
	"confirmed_by" uuid,
	"confirmed_via" text,
	CONSTRAINT "trip_plan_driver_trip_id_driver_id_pk" PRIMARY KEY("trip_id","driver_id"),
	CONSTRAINT "trip_plan_driver_confirmed_whole" CHECK (("trip_plan_driver"."confirmed_version" is null) = ("trip_plan_driver"."confirmed_at" is null)
        and ("trip_plan_driver"."confirmed_version" is null) = ("trip_plan_driver"."confirmed_by" is null)
        and ("trip_plan_driver"."confirmed_version" is null) = ("trip_plan_driver"."confirmed_via" is null)),
	CONSTRAINT "trip_plan_driver_via_known" CHECK ("trip_plan_driver"."confirmed_via" in ('app', 'tablet', 'office'))
);
--> statement-breakpoint
ALTER TABLE "trip_plan" ADD CONSTRAINT "trip_plan_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_plan" ADD CONSTRAINT "trip_plan_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_plan_driver" ADD CONSTRAINT "trip_plan_driver_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_plan_driver" ADD CONSTRAINT "trip_plan_driver_trip_id_trip_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."trip"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_plan_driver" ADD CONSTRAINT "trip_plan_driver_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_plan_driver" ADD CONSTRAINT "trip_plan_driver_confirmed_by_principal_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_plan_driver" ADD CONSTRAINT "trip_plan_driver_known_fk" FOREIGN KEY ("trip_id","known_version") REFERENCES "public"."trip_plan"("trip_id","version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "trip_plan_driver_driver_idx" ON "trip_plan_driver" USING btree ("driver_id");--> statement-breakpoint
ALTER TABLE "trip_plan" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "trip_plan" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "trip_plan" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))--> statement-breakpoint
ALTER TABLE "trip_plan_driver" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "trip_plan_driver" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "trip_plan_driver" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))