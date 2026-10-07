DROP INDEX "auth_failure_next_allowed_at_idx";--> statement-breakpoint
CREATE INDEX "auth_failure_next_allowed_at_key_idx" ON "auth_failure" USING btree ("next_allowed_at","key");