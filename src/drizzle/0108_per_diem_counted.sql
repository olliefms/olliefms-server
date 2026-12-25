CREATE TABLE "per_diem_counted" (
	"tenant_id" uuid DEFAULT ollie_current_tenant() NOT NULL,
	"driver_id" uuid NOT NULL,
	"first_day" date NOT NULL,
	"last_day" date NOT NULL,
	CONSTRAINT "per_diem_counted_driver_id_first_day_pk" PRIMARY KEY("driver_id","first_day"),
	CONSTRAINT "per_diem_counted_span" CHECK ("per_diem_counted"."last_day" >= "per_diem_counted"."first_day")
);
--> statement-breakpoint
ALTER TABLE "driver_away_day" ADD COLUMN "classification" text;--> statement-breakpoint
ALTER TABLE "per_diem_counted" ADD CONSTRAINT "per_diem_counted_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "per_diem_counted" ADD CONSTRAINT "per_diem_counted_driver_id_driver_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."driver"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "per_diem_counted" ENABLE ROW LEVEL SECURITY--> statement-breakpoint
ALTER TABLE "per_diem_counted" FORCE ROW LEVEL SECURITY--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "per_diem_counted" USING (ollie_tenant_visible("tenant_id")) WITH CHECK (ollie_tenant_visible("tenant_id"))
