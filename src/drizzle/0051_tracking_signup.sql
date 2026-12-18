ALTER TABLE "email_message" DROP CONSTRAINT "email_message_purpose_known";--> statement-breakpoint
ALTER TABLE "tracking_webhook" DROP CONSTRAINT "tracking_webhook_status";--> statement-breakpoint
ALTER TABLE "tracking_webhook_delivery" DROP CONSTRAINT "tracking_webhook_delivery_webhook_id_tracking_webhook_id_fk";
--> statement-breakpoint
ALTER TABLE "tracking_webhook" ALTER COLUMN "customer_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "tracking_link" ADD COLUMN "source_link_id" uuid;--> statement-breakpoint
ALTER TABLE "tracking_link" ADD COLUMN "confirm_hash" text;--> statement-breakpoint
ALTER TABLE "tracking_link" ADD COLUMN "confirm_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tracking_link" ADD COLUMN "confirm_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tracking_link" ADD COLUMN "confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tracking_webhook" ADD COLUMN "load_id" uuid;--> statement-breakpoint
ALTER TABLE "tracking_webhook" ADD COLUMN "source_link_id" uuid;--> statement-breakpoint
ALTER TABLE "tracking_webhook" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tracking_link" ADD CONSTRAINT "tracking_link_source_link_id_tracking_link_id_fk" FOREIGN KEY ("source_link_id") REFERENCES "public"."tracking_link"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_webhook" ADD CONSTRAINT "tracking_webhook_load_id_load_id_fk" FOREIGN KEY ("load_id") REFERENCES "public"."load"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_webhook" ADD CONSTRAINT "tracking_webhook_source_link_id_tracking_link_id_fk" FOREIGN KEY ("source_link_id") REFERENCES "public"."tracking_link"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_webhook_delivery" ADD CONSTRAINT "tracking_webhook_delivery_webhook_id_tracking_webhook_id_fk" FOREIGN KEY ("webhook_id") REFERENCES "public"."tracking_webhook"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tracking_link_source_idx" ON "tracking_link" USING btree ("source_link_id");--> statement-breakpoint
CREATE INDEX "tracking_webhook_load_idx" ON "tracking_webhook" USING btree ("load_id");--> statement-breakpoint
ALTER TABLE "email_message" ADD CONSTRAINT "email_message_purpose_known" CHECK ("email_message"."purpose" in ('test', 'tracking.link', 'tracking.update', 'tracking.confirm'));--> statement-breakpoint
ALTER TABLE "tracking_link" ADD CONSTRAINT "tracking_link_confirm_email" CHECK ("tracking_link"."confirm_hash" is null or "tracking_link"."kind" = 'email');--> statement-breakpoint
ALTER TABLE "tracking_webhook" ADD CONSTRAINT "tracking_webhook_owner" CHECK (("tracking_webhook"."customer_id" is null) <> ("tracking_webhook"."load_id" is null));--> statement-breakpoint
ALTER TABLE "tracking_webhook" ADD CONSTRAINT "tracking_webhook_status" CHECK ("tracking_webhook"."status" in ('pending', 'active', 'disabled'));