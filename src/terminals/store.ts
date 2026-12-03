import { and, asc, eq, gt, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { facility, terminal } from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { defaultTerminal, facilityUnavailable, nameTaken } from "../http/problems.js";

// Every write to the terminal table. Each runs in its caller's transaction and
// writes its events last.

export type TerminalRow = typeof terminal.$inferSelect;

export type TerminalInput = {
  name: string;
  facilityId?: string | null | undefined;
  timezone: string;
  notes?: string | null | undefined;
  isDefault?: boolean | undefined;
};

export type TerminalPatch = { [K in keyof TerminalInput]?: TerminalInput[K] | undefined } & {
  archived?: boolean | undefined;
};

// Held until commit by every terminal write, so which terminal is the default
// is decided by one writer at a time: the first terminal becomes the default,
// and moving the default never leaves two or none.
export const TERMINAL_WRITE_LOCK = 0x6f6c6c7465;

const lockTerminals = (tx: Tx) =>
  tx.execute(sql`select pg_advisory_xact_lock(${TERMINAL_WRITE_LOCK}::bigint)`);

const nameTakenProblem = () => nameTaken("Another terminal has this name");

async function guardName<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (err) {
    const { code, constraint } = pgErrorOf(err);
    if (code === UNIQUE_VIOLATION && constraint === "terminal_name_unique") throw nameTakenProblem();
    throw err;
  }
}

// The name check runs before the insert or update so the transaction is not
// spoiled by a unique violation; the index still decides a race.
async function assertNameFree(tx: Tx, name: string, except?: string) {
  const [clash] = await tx
    .select({ id: terminal.id })
    .from(terminal)
    .where(
      and(eq(sql`lower(${terminal.name})`, name.toLowerCase()), except ? ne(terminal.id, except) : undefined),
    )
    .limit(1);
  if (clash) throw nameTakenProblem();
}

// The default terminal other than the one given, made not the default. Its
// id, or null when there was none.
async function clearDefault(tx: Tx, except?: string): Promise<string | null> {
  const [was] = await tx
    .update(terminal)
    .set({ isDefault: false })
    .where(and(eq(terminal.isDefault, true), except ? ne(terminal.id, except) : undefined))
    .returning({ id: terminal.id });
  return was?.id ?? null;
}

// The facility a terminal is to be at: it must exist and be active. Share
// locked, so archiving it waits for this transaction, then sees the terminal.
async function assertFacilityUsable(tx: Tx, facilityId: string) {
  const [at] = await tx
    .select({ archivedAt: facility.archivedAt })
    .from(facility)
    .where(eq(facility.id, facilityId))
    .for("share");
  if (!at) throw facilityUnavailable("No facility has this id");
  if (at.archivedAt !== null) throw facilityUnavailable("The facility is archived; restore it first");
}

const event = (tx: Tx, actor: SignedIn, type: string, id: string, payload: Record<string, unknown>) =>
  writeEvent(tx, { type, entityKind: "terminal", entityId: id, actor, payload });

// A new terminal. It is the default when asked, or when no terminal is.
export async function createTerminal(tx: Tx, actor: SignedIn, input: TerminalInput): Promise<TerminalRow> {
  await lockTerminals(tx);
  await assertNameFree(tx, input.name);
  if (input.facilityId) await assertFacilityUsable(tx, input.facilityId);
  const [current] = await tx.select({ id: terminal.id }).from(terminal).where(eq(terminal.isDefault, true));
  const isDefault = input.isDefault === true || !current;
  const replaced = isDefault ? await clearDefault(tx) : null;
  const [row] = await guardName(
    tx
      .insert(terminal)
      .values({
        name: input.name,
        facilityId: input.facilityId ?? null,
        timezone: input.timezone,
        notes: input.notes ?? null,
        isDefault,
        createdBy: actor.principalId,
      })
      .returning(),
  );
  if (!row) throw new Error("createTerminal: insert returned no row");
  if (replaced) await event(tx, actor, "terminal.updated", replaced, { changed: ["isDefault"] });
  await event(tx, actor, "terminal.created", row.id, { name: row.name, isDefault: row.isDefault });
  return row;
}

// The terminal as it is after the patch, or undefined when there is none. A
// patch that changes nothing writes nothing.
export async function updateTerminal(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: TerminalPatch,
  now = new Date(),
): Promise<TerminalRow | undefined> {
  await lockTerminals(tx);
  const [before] = await tx.select().from(terminal).where(eq(terminal.id, id)).for("update");
  if (!before) return undefined;
  const archived = patch.archived ?? before.archivedAt !== null;
  const isDefault = patch.isDefault ?? before.isDefault;
  if (before.isDefault && !isDefault) {
    throw defaultTerminal("A terminal stops being the default only when another becomes it");
  }
  if (isDefault && archived) {
    throw defaultTerminal(
      before.isDefault
        ? "The default terminal cannot be archived; make another terminal the default first"
        : "An archived terminal cannot be the default; restore it first",
    );
  }
  const next: Partial<TerminalRow> = {};
  if (patch.name !== undefined && patch.name !== before.name) next.name = patch.name;
  if (patch.facilityId !== undefined && patch.facilityId !== before.facilityId) {
    next.facilityId = patch.facilityId;
  }
  if (patch.timezone !== undefined && patch.timezone !== before.timezone) next.timezone = patch.timezone;
  if (patch.notes !== undefined && patch.notes !== before.notes) next.notes = patch.notes;
  if (isDefault !== before.isDefault) next.isDefault = isDefault;
  if (archived !== (before.archivedAt !== null)) next.archivedAt = archived ? now : null;
  const changed = Object.keys(next).map((key) => (key === "archivedAt" ? "archived" : key));
  if (!changed.length) return before;
  // A change of case alone is the same name to the index, and allowed.
  if (next.name !== undefined) await assertNameFree(tx, next.name, id);
  // A terminal being restored onto an archived facility is refused too.
  const facilityId = next.facilityId === undefined ? before.facilityId : next.facilityId;
  if (facilityId && (next.facilityId || next.archivedAt === null)) await assertFacilityUsable(tx, facilityId);
  const replaced = next.isDefault ? await clearDefault(tx, id) : null;
  const [row] = await guardName(tx.update(terminal).set(next).where(eq(terminal.id, id)).returning());
  if (!row) throw new Error("updateTerminal: update returned no row");
  if (replaced) await event(tx, actor, "terminal.updated", replaced, { changed: ["isDefault"] });
  await event(tx, actor, "terminal.updated", row.id, { changed });
  return row;
}

export const findTerminal = async (tx: Pick<Tx, "select">, id: string) =>
  (await tx.select().from(terminal).where(eq(terminal.id, id)))[0];

export function listTerminals(
  db: Pick<Tx, "select">,
  q: { limit: number; after?: string | undefined; archived: "false" | "true" | "any" },
) {
  return db
    .select()
    .from(terminal)
    .where(
      and(
        q.archived === "false" ? isNull(terminal.archivedAt) : undefined,
        q.archived === "true" ? isNotNull(terminal.archivedAt) : undefined,
        q.after ? gt(terminal.id, q.after) : undefined,
      ),
    )
    .orderBy(asc(terminal.id))
    .limit(q.limit + 1);
}
