CREATE TABLE "route_leg" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"from_lat" double precision NOT NULL,
	"from_lng" double precision NOT NULL,
	"to_lat" double precision NOT NULL,
	"to_lng" double precision NOT NULL,
	"hazmat" boolean NOT NULL,
	"miles" numeric(8, 2),
	"answered_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "route_leg_from_lat_from_lng_to_lat_to_lng_hazmat_tenant_id_pk" PRIMARY KEY("from_lat","from_lng","to_lat","to_lng","hazmat","tenant_id"),
	CONSTRAINT "route_leg_miles_range" CHECK ("route_leg"."miles" >= 0)
);
--> statement-breakpoint
ALTER TABLE "route_leg" ADD CONSTRAINT "route_leg_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_leg" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "route_leg" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "route_leg" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
