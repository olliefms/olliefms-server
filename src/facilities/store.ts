import { and, arrayContains, asc, eq, gt, ilike, isNotNull, isNull, or } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { type FacilityContact, facility } from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { FOREIGN_KEY_VIOLATION, pgErrorOf } from "../http/fields.js";
import { facilityInUse } from "../http/problems.js";

// Every write to the facility table. Each runs in its caller's transaction and
// writes its event last.

export type FacilityRow = typeof facility.$inferSelect;

export type FacilityInput = {
  name: string;
  address: string;
  lat?: number | null | undefined;
  lng?: number | null | undefined;
  timezone?: string | null | undefined;
  notes?: string | null | undefined;
  tags?: string[] | undefined;
  contacts?: FacilityContact[] | undefined;
};

export type FacilityPatch = { [K in keyof FacilityInput]?: FacilityInput[K] | undefined } & {
  archived?: boolean | undefined;
};

const event = (tx: Tx, actor: SignedIn, type: string, id: string, payload: Record<string, unknown>) =>
  writeEvent(tx, { type, entityKind: "facility", entityId: id, actor, payload });

export async function createFacility(tx: Tx, actor: SignedIn, input: FacilityInput): Promise<FacilityRow> {
  const [row] = await tx
    .insert(facility)
    .values({
      name: input.name,
      address: input.address,
      lat: input.lat ?? null,
      lng: input.lng ?? null,
      timezone: input.timezone ?? null,
      notes: input.notes ?? null,
      tags: input.tags ?? [],
      contacts: input.contacts ?? [],
      createdBy: actor.principalId,
    })
    .returning();
  if (!row) throw new Error("createFacility: insert returned no row");
  await event(tx, actor, "facility.created", row.id, { name: row.name });
  return row;
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// The facility as it is after the patch, or undefined when there is none. A
// new address without coordinates clears the old ones: they were for the old
// address. A patch that changes nothing writes nothing.
export async function updateFacility(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: FacilityPatch,
  now = new Date(),
): Promise<FacilityRow | undefined> {
  const [before] = await tx.select().from(facility).where(eq(facility.id, id)).for("update");
  if (!before) return undefined;
  const next: Partial<FacilityRow> = {};
  if (patch.name !== undefined && patch.name !== before.name) next.name = patch.name;
  if (patch.address !== undefined && patch.address !== before.address) next.address = patch.address;
  if (patch.lat !== undefined && patch.lng !== undefined) {
    if (patch.lat !== before.lat || patch.lng !== before.lng) {
      next.lat = patch.lat;
      next.lng = patch.lng;
    }
  } else if (next.address !== undefined && before.lat !== null) {
    next.lat = null;
    next.lng = null;
  }
  if (patch.timezone !== undefined && patch.timezone !== before.timezone) next.timezone = patch.timezone;
  if (patch.notes !== undefined && patch.notes !== before.notes) next.notes = patch.notes;
  if (patch.tags !== undefined && !sameJson(patch.tags, before.tags)) next.tags = patch.tags;
  if (patch.contacts !== undefined && !sameJson(patch.contacts, before.contacts))
    next.contacts = patch.contacts;
  if (patch.archived !== undefined && patch.archived !== (before.archivedAt !== null)) {
    next.archivedAt = patch.archived ? now : null;
  }
  const changed = Object.keys(next)
    .filter((key) => key !== "lng")
    .map((key) => (key === "archivedAt" ? "archived" : key === "lat" ? "coordinates" : key));
  if (!changed.length) return before;
  const [row] = await tx.update(facility).set(next).where(eq(facility.id, id)).returning();
  if (!row) throw new Error("updateFacility: update returned no row");
  await event(tx, actor, "facility.updated", row.id, { changed });
  return row;
}

// True when the facility was deleted, false when there was none. One that
// something refers to is refused (409 facility-in-use).
export async function deleteFacility(tx: Tx, actor: SignedIn, id: string): Promise<boolean> {
  let gone: { id: string; name: string } | undefined;
  try {
    [gone] = await tx
      .delete(facility)
      .where(eq(facility.id, id))
      .returning({ id: facility.id, name: facility.name });
  } catch (err) {
    if (pgErrorOf(err).code === FOREIGN_KEY_VIOLATION) throw facilityInUse();
    throw err;
  }
  if (!gone) return false;
  await event(tx, actor, "facility.deleted", gone.id, { name: gone.name });
  return true;
}

export const findFacility = async (db: Pick<Tx, "select">, id: string) =>
  (await db.select().from(facility).where(eq(facility.id, id)))[0];

// A LIKE pattern that matches the text given anywhere, literally.
const containing = (text: string) => `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

export function listFacilities(
  db: Pick<Tx, "select">,
  q: {
    limit: number;
    after?: string | undefined;
    archived: "false" | "true" | "any";
    q?: string | undefined;
    tag?: string | undefined;
  },
) {
  return db
    .select()
    .from(facility)
    .where(
      and(
        q.archived === "false" ? isNull(facility.archivedAt) : undefined,
        q.archived === "true" ? isNotNull(facility.archivedAt) : undefined,
        q.q ? or(ilike(facility.name, containing(q.q)), ilike(facility.address, containing(q.q))) : undefined,
        q.tag ? arrayContains(facility.tags, [q.tag]) : undefined,
        q.after ? gt(facility.id, q.after) : undefined,
      ),
    )
    .orderBy(asc(facility.id))
    .limit(q.limit + 1);
}
