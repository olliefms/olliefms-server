ALTER TABLE "trailer" ADD COLUMN "inspection_due_on" date;--> statement-breakpoint
ALTER TABLE "trailer" ADD COLUMN "registration_expires_on" date;--> statement-breakpoint
ALTER TABLE "trailer_hitch" ADD COLUMN "dropped_facility_id" uuid;--> statement-breakpoint
ALTER TABLE "truck" ADD COLUMN "inspection_due_on" date;--> statement-breakpoint
ALTER TABLE "truck" ADD COLUMN "registration_expires_on" date;--> statement-breakpoint
ALTER TABLE "truck" ADD COLUMN "ownership" text DEFAULT 'fleet' NOT NULL;--> statement-breakpoint
ALTER TABLE "truck" ADD COLUMN "owner_name" text;--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "classification" text DEFAULT 'company' NOT NULL;--> statement-breakpoint
ALTER TABLE "driver" ADD COLUMN "terminated_on" date;--> statement-breakpoint
ALTER TABLE "trailer_hitch" ADD CONSTRAINT "trailer_hitch_dropped_facility_id_facility_id_fk" FOREIGN KEY ("dropped_facility_id") REFERENCES "public"."facility"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "trailer_hitch_dropped_facility_idx" ON "trailer_hitch" USING btree ("dropped_facility_id") WHERE "trailer_hitch"."dropped_facility_id" is not null;--> statement-breakpoint
ALTER TABLE "trailer_hitch" ADD CONSTRAINT "trailer_hitch_dropped_facility" CHECK ("trailer_hitch"."dropped_facility_id" is null or "trailer_hitch"."dropped_at" is not null);--> statement-breakpoint
ALTER TABLE "truck" ADD CONSTRAINT "truck_ownership_known" CHECK ("truck"."ownership" in ('fleet', 'leased', 'owner_operator'));--> statement-breakpoint
ALTER TABLE "driver" ADD CONSTRAINT "driver_classification_known" CHECK ("driver"."classification" in ('company', 'owner_operator', 'lease_purchase'));--> statement-breakpoint
ALTER TABLE "driver" ADD CONSTRAINT "driver_terminated_after_hired" CHECK ("driver"."terminated_on" >= "driver"."hired_on");