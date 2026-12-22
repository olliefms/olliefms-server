-- A person is shown by name, no longer by username. Rows written before took the
-- username as their display name: give each the name it holds. A built-in
-- account's name is its user's, which a person may have changed since; a display
-- name that is no longer the username was chosen, and stays.
UPDATE "principal" p SET "display_name" = u."name"
FROM "user" u
WHERE p."issuer" = 'builtin' AND p."subject" = u."id"::text AND p."tenant_id" = u."tenant_id"
  AND p."display_name" = p."username" AND btrim(u."name") <> '' AND u."name" <> p."display_name";--> statement-breakpoint
UPDATE "principal" SET "display_name" = "name"
WHERE "kind" = 'user' AND "issuer" NOT IN ('builtin', 'device')
  AND "display_name" = "username" AND btrim("name") <> '' AND "name" <> "display_name";
