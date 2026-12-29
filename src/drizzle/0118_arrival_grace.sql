ALTER TABLE "customer" ADD COLUMN "arrival_grace_minutes" integer;--> statement-breakpoint
ALTER TABLE "load" ADD COLUMN "arrival_grace_minutes" integer;--> statement-breakpoint
ALTER TABLE "load_stop" ADD COLUMN "arrival_grace_minutes" integer;--> statement-breakpoint
ALTER TABLE "customer" ADD CONSTRAINT "customer_arrival_grace_range" CHECK ("customer"."arrival_grace_minutes" between 0 and 10080);--> statement-breakpoint
ALTER TABLE "load" ADD CONSTRAINT "load_arrival_grace_range" CHECK ("load"."arrival_grace_minutes" between 0 and 10080);--> statement-breakpoint
ALTER TABLE "load_stop" ADD CONSTRAINT "load_stop_arrival_grace_range" CHECK ("load_stop"."arrival_grace_minutes" between 0 and 10080);