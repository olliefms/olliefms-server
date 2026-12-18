-- Issue #88: a trailer unit number is unique per owner among active trailers.
-- The fleet's own trailers share one key; another owner's are keyed by owner
-- name (case ignored). Looser than before, so existing rows always fit.
DROP INDEX "trailer_unit_number_active";--> statement-breakpoint
CREATE UNIQUE INDEX "trailer_unit_number_active" ON "trailer" USING btree (tenant_id,lower("unit_number"),(case when "ownership" = 'fleet' then '' else lower(coalesce("owner_name", '')) end)) WHERE "trailer"."archived_at" is null;
