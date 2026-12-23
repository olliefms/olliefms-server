-- When an account first had a way to sign in. Kept when the credential is
-- removed later, so the operator's invitation of a company's first owner
-- (src/idp/ownerInvitation.ts) can never open a company that has been in use.
SET LOCAL lock_timeout = '30s';--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "set_up_at" timestamp with time zone;--> statement-breakpoint
-- Accounts from before: one with a credential now, or one that has been used.
UPDATE "user" u SET "set_up_at" = now()
WHERE EXISTS (SELECT 1 FROM "account" a WHERE a."user_id" = u."id" AND a."password" IS NOT NULL)
  OR EXISTS (SELECT 1 FROM "passkey" p WHERE p."user_id" = u."id")
  OR EXISTS (SELECT 1 FROM "principal" r WHERE r."id" = u."id" AND r."last_seen_at" IS NOT NULL);--> statement-breakpoint
CREATE FUNCTION user_set_up() RETURNS trigger AS $$
BEGIN
  UPDATE "user" SET set_up_at = now() WHERE id = NEW.user_id AND set_up_at IS NULL;
  RETURN NULL;
END $$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER user_set_up AFTER INSERT OR UPDATE OF "password" ON "account"
  FOR EACH ROW WHEN (NEW."password" IS NOT NULL) EXECUTE FUNCTION user_set_up();--> statement-breakpoint
CREATE TRIGGER user_set_up AFTER INSERT ON "passkey" FOR EACH ROW EXECUTE FUNCTION user_set_up();
