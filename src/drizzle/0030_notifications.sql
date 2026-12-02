CREATE TABLE "notification" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"recipient_principal_id" uuid NOT NULL,
	"type" text NOT NULL,
	"entity_kind" text,
	"entity_id" text,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_recipient_principal_id_principal_id_fk" FOREIGN KEY ("recipient_principal_id") REFERENCES "public"."principal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_recipient_idx" ON "notification" USING btree ("recipient_principal_id","id");--> statement-breakpoint
-- Delivered at commit, like events (0004), on a channel of its own.
CREATE OR REPLACE FUNCTION notification_notify() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('olliefms_notifications', NEW.id::text);
  RETURN NEW;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER notification_notify AFTER INSERT ON "notification" FOR EACH ROW EXECUTE FUNCTION notification_notify();
