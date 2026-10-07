ALTER TABLE "session" ADD COLUMN "device_session_id" uuid;--> statement-breakpoint
CREATE INDEX "session_deviceSessionId_idx" ON "session" USING btree ("device_session_id");