CREATE TABLE "fleet" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"notes" text,
	"archived_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fleet" ADD CONSTRAINT "fleet_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trailer" ADD COLUMN "fleet_id" uuid;--> statement-breakpoint
ALTER TABLE "truck" ADD COLUMN "fleet_id" uuid;--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "fleet_id" uuid;--> statement-breakpoint
ALTER TABLE "fleet" ADD CONSTRAINT "fleet_created_by_principal_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "fleet_name_unique" ON "fleet" USING btree (tenant_id,lower("name"));--> statement-breakpoint
ALTER TABLE "trailer" ADD CONSTRAINT "trailer_fleet_id_fleet_id_fk" FOREIGN KEY ("fleet_id") REFERENCES "public"."fleet"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "truck" ADD CONSTRAINT "truck_fleet_id_fleet_id_fk" FOREIGN KEY ("fleet_id") REFERENCES "public"."fleet"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver" ADD CONSTRAINT "driver_fleet_id_fleet_id_fk" FOREIGN KEY ("fleet_id") REFERENCES "public"."fleet"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "trailer_fleet_idx" ON "trailer" USING btree ("fleet_id");--> statement-breakpoint
CREATE INDEX "truck_fleet_idx" ON "truck" USING btree ("fleet_id");--> statement-breakpoint
CREATE INDEX "driver_fleet_idx" ON "driver" USING btree ("fleet_id");--> statement-breakpoint
ALTER TABLE "fleet" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "fleet" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "fleet" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
