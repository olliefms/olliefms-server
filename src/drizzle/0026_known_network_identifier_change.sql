-- A known network names an identifier (`name:<username> net:…`, `mail:<email>
-- net:…`). When a user's username or email changes, by any path, its rows go:
-- the new identifier has signed in from nowhere yet.
CREATE FUNCTION "auth_known_network_forget"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM "auth_known_network" WHERE "user_id" = NEW."id";
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "auth_known_network_forget" AFTER UPDATE OF "username", "email" ON "user"
  FOR EACH ROW WHEN (OLD."username" IS DISTINCT FROM NEW."username" OR OLD."email" IS DISTINCT FROM NEW."email")
  EXECUTE FUNCTION "auth_known_network_forget"();
