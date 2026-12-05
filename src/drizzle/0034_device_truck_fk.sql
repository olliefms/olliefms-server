-- Devices were enrolled with any uuid as their truck until trucks existed. Each
-- truck id no truck has gets a stand-in truck, so the foreign key holds and no
-- device row is lost: active while one of its devices is unrevoked (a truck with
-- an unrevoked device cannot be archived), archived otherwise. Its creator is
-- the principal that enrolled its first device.
INSERT INTO "truck" ("id", "unit_number", "notes", "archived_at", "created_by", "created_at")
SELECT
  d."truck_id",
  'unknown-' || d."truck_id"::text,
  'Created by migration 0034 for devices enrolled before trucks were checked. Give it its unit number and details, or revoke its devices and archive it.',
  CASE WHEN bool_or(d."revoked_at" IS NULL) THEN NULL ELSE now() END,
  (array_agg(d."enrolled_by" ORDER BY d."created_at", d."id"))[1],
  min(d."created_at")
FROM "device" d
WHERE NOT EXISTS (SELECT 1 FROM "truck" t WHERE t."id" = d."truck_id")
GROUP BY d."truck_id";--> statement-breakpoint
ALTER TABLE "device" ADD CONSTRAINT "device_truck_id_truck_id_fk" FOREIGN KEY ("truck_id") REFERENCES "public"."truck"("id") ON DELETE no action ON UPDATE no action;
