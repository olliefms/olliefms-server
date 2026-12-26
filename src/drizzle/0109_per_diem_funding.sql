ALTER TABLE "per_diem_terms" ADD COLUMN "funding" text;--> statement-breakpoint
ALTER TABLE "per_diem_terms" ADD COLUMN "wage_percent" numeric(7, 4);--> statement-breakpoint
ALTER TABLE "per_diem_terms" ADD COLUMN "drivers_choose" boolean;--> statement-breakpoint
ALTER TABLE "per_diem_terms" ADD COLUMN "joined" boolean;--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ADD COLUMN "per_diem_funding" text;--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ADD COLUMN "wage_percent" numeric(7, 4);--> statement-breakpoint
ALTER TABLE "per_diem_terms" ADD CONSTRAINT "per_diem_terms_funding_known" CHECK ("per_diem_terms"."funding" in ('on_top', 'lower_rate', 'from_total'));--> statement-breakpoint
ALTER TABLE "per_diem_terms" ADD CONSTRAINT "per_diem_terms_wage_percent" CHECK ("per_diem_terms"."wage_percent" > 0 and "per_diem_terms"."wage_percent" < 100);--> statement-breakpoint
ALTER TABLE "trip_pay_snapshot" ADD CONSTRAINT "trip_pay_snapshot_per_diem" CHECK ("trip_pay_snapshot"."per_diem_funding" in ('none', 'on_top', 'lower_rate', 'from_total')
        and ("trip_pay_snapshot"."wage_percent" is not null) = ("trip_pay_snapshot"."per_diem_funding" is not null and "trip_pay_snapshot"."per_diem_funding" = 'lower_rate'));