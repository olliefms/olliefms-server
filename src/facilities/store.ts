import { and, arrayContains, asc, eq, gt, ilike, isNotNull, isNull, ne, or } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { type FacilityContact, facility, terminal } from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { FOREIGN_KEY_VIOLATION, pgErrorOf } from "../http/fields.js";
import { facilityInUse } from "../http/problems.js";
import type { FacilityAddress } from "../policy/facilities.js";
import { lockTerminals } from "../terminals/store.js";

// Every write to the facility table. Each runs in its caller's transaction and
// writes its event last.

export type FacilityRow = typeof facility.$inferSelect;

export type FacilityInput = {
  name: string;
  address: FacilityAddress;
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
      ...addressColumns(input.address),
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

// JSON with every object's keys sorted. jsonb keeps keys in its own order
// (shorter first), not the order they were written in, so a stored value and
// the same value from a request compare equal only in this form.
const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
  );
};
const sameJson = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

const addressColumns = (a: FacilityAddress) => ({
  addressLine1: a.line1,
  addressLine2: a.line2,
  city: a.city,
  state: a.state,
  postalCode: a.postalCode,
  country: a.country,
});

// The names payload.changed uses: the address parts are one field.
const CHANGE_NAMES: Record<string, string> = {
  archivedAt: "archived",
  lat: "coordinates",
  addressLine1: "address",
  addressLine2: "address",
  city: "address",
  state: "address",
  postalCode: "address",
  country: "address",
};

// An active terminal is at the facility: it may not be archived. The facility
// row is locked for update first, so a terminal write that would move onto it
// waits for this transaction and then sees it archived.
async function assertNoActiveTerminal(tx: Tx, facilityId: string) {
  const [at] = await tx
    .select({ id: terminal.id })
    .from(terminal)
    .where(and(eq(terminal.facilityId, facilityId), isNull(terminal.archivedAt)))
    .limit(1);
  if (at) throw facilityInUse("An active terminal is at this facility; move or archive the terminal first");
}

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
  // Before the row lock, in the order terminal writes take them: a new time
  // zone is handed on to the terminals at the facility.
  if (patch.timezone !== undefined) await lockTerminals(tx);
  const [before] = await tx.select().from(facility).where(eq(facility.id, id)).for("update");
  if (!before) return undefined;
  const next: Partial<FacilityRow> = {};
  if (patch.name !== undefined && patch.name !== before.name) next.name = patch.name;
  let moved = false;
  if (patch.address !== undefined) {
    const columns = addressColumns(patch.address);
    for (const [key, value] of Object.entries(columns) as [keyof typeof columns, string | null][]) {
      if (value !== before[key]) {
        Object.assign(next, { [key]: value });
        moved = true;
      }
    }
  }
  if (patch.lat !== undefined && patch.lng !== undefined) {
    if (patch.lat !== before.lat || patch.lng !== before.lng) {
      next.lat = patch.lat;
      next.lng = patch.lng;
    }
  } else if (moved && before.lat !== null) {
    next.lat = null;
    next.lng = null;
  }
  if (patch.timezone !== undefined && patch.timezone !== before.timezone) next.timezone = patch.timezone;
  if (patch.notes !== undefined && patch.notes !== before.notes) next.notes = patch.notes;
  if (patch.tags !== undefined && !sameJson(patch.tags, before.tags)) next.tags = patch.tags;
  if (patch.contacts !== undefined && !sameJson(patch.contacts, before.contacts))
    next.contacts = patch.contacts;
  if (patch.archived !== undefined && patch.archived !== (before.archivedAt !== null)) {
    if (patch.archived) await assertNoActiveTerminal(tx, id);
    next.archivedAt = patch.archived ? now : null;
  }
  const changed = [
    ...new Set(
      Object.keys(next)
        .filter((key) => key !== "lng")
        .map((key) => CHANGE_NAMES[key] ?? key),
    ),
  ];
  if (!changed.length) return before;
  const [row] = await tx.update(facility).set(next).where(eq(facility.id, id)).returning();
  if (!row) throw new Error("updateFacility: update returned no row");
  // Terminals follow their facility's time zone. Clearing it leaves theirs.
  const following = next.timezone
    ? await tx
        .update(terminal)
        .set({ timezone: next.timezone })
        .where(and(eq(terminal.facilityId, id), ne(terminal.timezone, next.timezone)))
        .returning({ id: terminal.id })
    : [];
  for (const t of following) {
    await writeEvent(tx, {
      type: "terminal.updated",
      entityKind: "terminal",
      entityId: t.id,
      actor,
      payload: { changed: ["timezone"] },
    });
  }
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
    state?: string | undefined;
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
        q.q
          ? or(
              ilike(facility.name, containing(q.q)),
              ilike(facility.addressLine1, containing(q.q)),
              ilike(facility.city, containing(q.q)),
            )
          : undefined,
        q.state ? eq(facility.state, q.state) : undefined,
        q.tag ? arrayContains(facility.tags, [q.tag]) : undefined,
        q.after ? gt(facility.id, q.after) : undefined,
      ),
    )
    .orderBy(asc(facility.id))
    .limit(q.limit + 1);
}
