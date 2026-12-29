import { and, eq, ilike, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Db, Tx } from "../db/client.js";
import { driver, principal, settlement, truckSeat } from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import {
  assertFleetOpen,
  defaultTerminalId,
  fleetEvent,
  fleetToday,
  lockFleet,
  terminalFor,
} from "../fleet/common.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { FOREIGN_KEY_VIOLATION, pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { driverInUse, Problem, principalUnavailable } from "../http/problems.js";
import { byDay, naturally, type Place, sortedBy, sorting } from "../http/sorting.js";
import { type PayRatesPatch, payRateChanges } from "../pay/rates.js";
import { assertPlanOpen, planForNew } from "../payPlans/store.js";
import { keepingFirstDays } from "../perDiem/terms.js";
import { openTripOf } from "../trips/inUse.js";
import { contactChanges, type EmergencyContactInput, type MailingAddressInput } from "./contact.js";

// Every write to the driver table. Each runs in its caller's transaction,
// takes the fleet lock first, and queues its events, written at commit. Seats are written by
// src/assets/store.ts.

export type DriverRow = typeof driver.$inferSelect;
// A driver with the truck it is seated in now, if any.
export type DriverWithSeat = DriverRow & { truckId: string | null };

export type DriverInput = {
  name: string;
  principalId?: string | null | undefined;
  terminalId?: string | null | undefined;
  fleetId?: string | null | undefined;
  phone?: string | null | undefined;
  email?: string | null | undefined;
  licenseNumber?: string | null | undefined;
  licenseState?: string | null | undefined;
  licenseExpiresOn?: string | null | undefined;
  cdlClass?: string | null | undefined;
  cdlEndorsements?: string[] | undefined;
  medicalCardExpiresOn?: string | null | undefined;
  classification?: string | undefined;
  hiredOn?: string | null | undefined;
  terminatedOn?: string | null | undefined;
  dateOfBirth?: string | null | undefined;
  notes?: string | null | undefined;
  hasPet?: boolean | null | undefined;
  smokes?: boolean | null | undefined;
  emergencyContact?: EmergencyContactInput | null | undefined;
  mailingAddress?: MailingAddressInput | null | undefined;
  payRates?: PayRatesPatch | undefined;
  // Null: their fleet's, else the company's.
  payPlanId?: string | null | undefined;
  settlesThroughDriverId?: string | null | undefined;
};

export type DriverPatch = { [K in keyof DriverInput]?: DriverInput[K] | undefined } & {
  archived?: boolean | undefined;
};

const PLAIN = [
  "name",
  "phone",
  "email",
  "licenseNumber",
  "licenseState",
  "licenseExpiresOn",
  "cdlClass",
  "medicalCardExpiresOn",
  "classification",
  "hiredOn",
  "terminatedOn",
  "dateOfBirth",
  "notes",
] as const;
const DECLARED = ["hasPet", "smokes"] as const;

const invalid = (detail: string) => new Problem(400, "validation", "Validation Failed", detail);

// A driver whose termination date has come (on or before the fleet's date at
// that moment) is no longer employed: they cannot be seated, and one seated
// cannot be given such a date.
export const isTerminated = (terminatedOn: string | null, fleetDate: string) =>
  terminatedOn !== null && terminatedOn <= fleetDate;

function assertEmploymentDates(hiredOn: string | null, terminatedOn: string | null) {
  if (hiredOn !== null && terminatedOn !== null && terminatedOn < hiredOn) {
    throw invalid("terminatedOn cannot be before hiredOn");
  }
}

// A principal a driver may be linked to: an active or disabled user (never a
// device or service account) that no other driver is linked to.
async function assertLinkable(tx: Tx, principalId: string, except?: string) {
  const [who] = await tx
    .select({ kind: principal.kind })
    .from(principal)
    .where(eq(principal.id, principalId))
    .for("share");
  if (!who) throw principalUnavailable("No principal has this id");
  if (who.kind !== "user") throw principalUnavailable("Only a user's principal can be linked to a driver");
  const [other] = await tx
    .select({ id: driver.id })
    .from(driver)
    .where(and(eq(driver.principalId, principalId), except ? ne(driver.id, except) : undefined))
    .limit(1);
  if (other) throw principalUnavailable("This principal is linked to another driver");
}

async function guardLink<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (err) {
    const { code, constraint } = pgErrorOf(err);
    if (code === UNIQUE_VIOLATION && constraint === "driver_principal_unique") {
      throw principalUnavailable("This principal is linked to another driver");
    }
    throw err;
  }
}

export async function currentTruckOf(tx: Pick<Tx, "select">, driverId: string): Promise<string | null> {
  const [seat] = await tx
    .select({ truckId: truckSeat.truckId })
    .from(truckSeat)
    .where(and(eq(truckSeat.driverId, driverId), isNull(truckSeat.unseatedAt)));
  return seat?.truckId ?? null;
}

// The declaration columns a write sets: hasPet and smokes as given, and when
// either changes, when and by whom.
function declarations(before: DriverRow | null, input: DriverPatch, actor: SignedIn, now: Date) {
  const out: Partial<DriverRow> = {};
  for (const key of DECLARED) {
    const value = input[key];
    if (value !== undefined && value !== (before ? before[key] : null)) out[key] = value;
  }
  if (Object.keys(out).length) {
    out.declaredAt = now;
    out.declaredBy = actor.principalId;
  }
  return out;
}

export async function createDriver(
  tx: Tx,
  actor: SignedIn,
  input: DriverInput,
  now = new Date(),
): Promise<DriverWithSeat> {
  await lockFleet(tx);
  if (input.principalId) await assertLinkable(tx, input.principalId);
  const terminalId =
    input.terminalId === undefined
      ? await defaultTerminalId(tx)
      : await terminalFor(tx, input.terminalId, true);
  if (input.fleetId) await assertFleetOpen(tx, input.fleetId);
  assertEmploymentDates(input.hiredOn ?? null, input.terminatedOn ?? null);
  if (input.settlesThroughDriverId) await assertSettlesThrough(tx, null, input.settlesThroughDriverId);
  if (input.payPlanId) await assertPlanOpen(tx, input.payPlanId);
  const payPlanId =
    input.payPlanId === undefined
      ? await planForNew(tx, { terminalId, fleetId: input.fleetId ?? null })
      : input.payPlanId;
  const { set: rates } = payRateChanges(null, input.payRates);
  const [row] = await guardLink(
    tx
      .insert(driver)
      .values({
        name: input.name,
        principalId: input.principalId ?? null,
        terminalId,
        fleetId: input.fleetId ?? null,
        phone: input.phone ?? null,
        email: input.email ?? null,
        licenseNumber: input.licenseNumber ?? null,
        licenseState: input.licenseState ?? null,
        licenseExpiresOn: input.licenseExpiresOn ?? null,
        cdlClass: input.cdlClass ?? null,
        cdlEndorsements: input.cdlEndorsements ?? [],
        medicalCardExpiresOn: input.medicalCardExpiresOn ?? null,
        ...(input.classification !== undefined ? { classification: input.classification } : {}),
        hiredOn: input.hiredOn ?? null,
        terminatedOn: input.terminatedOn ?? null,
        dateOfBirth: input.dateOfBirth ?? null,
        notes: input.notes ?? null,
        ...declarations(null, input, actor, now),
        ...contactChanges(null, input).set,
        ...rates,
        payPlanId,
        settlesThroughDriverId: input.settlesThroughDriverId ?? null,
        createdBy: actor.principalId,
      })
      .returning(),
  );
  if (!row) throw new Error("createDriver: insert returned no row");
  fleetEvent(tx, actor, DRIVER_KIND, "created", row.id, { name: row.name });
  return { ...row, truckId: null };
}

// A hired driver settles through an owner-operator (ST7): one level only, and
// not while a draft statement of either is open, whose lines would move.
async function assertSettlesThrough(
  tx: Tx,
  id: string | null,
  through: string | null,
  was: string | null = null,
) {
  if (through !== null) {
    if (through === id) throw invalid("A driver cannot settle through themselves");
    const [owner] = await tx
      .select({ id: driver.id, through: driver.settlesThroughDriverId })
      .from(driver)
      .where(eq(driver.id, through));
    if (!owner) throw invalid("settlesThroughDriverId: no such driver");
    if (owner.through) throw invalid("settlesThroughDriverId: that driver settles through another driver");
    if (id) {
      const [hires] = await tx
        .select({ id: driver.id })
        .from(driver)
        .where(eq(driver.settlesThroughDriverId, id))
        .limit(1);
      if (hires) throw invalid("Other drivers settle through this one, so it cannot settle through another");
    }
  }
  if (id === null) return;
  const involved = [id, through, was].filter((x): x is string => x !== null);
  const [draft] = await tx
    .select({ id: settlement.id })
    .from(settlement)
    .where(and(inArray(settlement.driverId, involved), isNull(settlement.approvedAt)))
    .limit(1);
  if (draft) {
    throw new Problem(
      409,
      "settlement-state",
      "Conflict",
      "A draft statement is open for this driver or the one they settle through; approve or delete it first",
      { settlementId: draft.id },
    );
  }
}

// The driver as it is after the patch, or undefined when there is none. A
// patch that changes nothing writes nothing.
export async function updateDriver(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: DriverPatch,
  now = new Date(),
): Promise<DriverWithSeat | undefined> {
  await lockFleet(tx);
  const [before] = await tx.select().from(driver).where(eq(driver.id, id)).for("update");
  if (!before) return undefined;
  const truckId = await currentTruckOf(tx, id);
  const next: Partial<DriverRow> = {};
  for (const key of PLAIN) {
    const value = patch[key];
    if (value !== undefined && value !== before[key]) (next as Record<string, unknown>)[key] = value;
  }
  if (patch.cdlEndorsements !== undefined && patch.cdlEndorsements.join() !== before.cdlEndorsements.join()) {
    next.cdlEndorsements = patch.cdlEndorsements;
  }
  const archived = patch.archived ?? before.archivedAt !== null;
  const restoring = !archived && before.archivedAt !== null;
  if (archived !== (before.archivedAt !== null)) {
    if (archived && truckId !== null) {
      throw driverInUse("The driver is seated in a truck; take them off its roster first");
    }
    const onTrip = archived ? await openTripOf(tx, { driverId: id }) : null;
    if (onTrip) throw driverInUse(`The driver is on trip ${onTrip}, which is not completed or cancelled`);
    next.archivedAt = archived ? now : null;
  }
  if (next.hiredOn !== undefined || next.terminatedOn !== undefined) {
    const terminatedOn = next.terminatedOn === undefined ? before.terminatedOn : next.terminatedOn;
    assertEmploymentDates(next.hiredOn === undefined ? before.hiredOn : next.hiredOn, terminatedOn);
    if (
      truckId !== null &&
      next.terminatedOn !== undefined &&
      isTerminated(terminatedOn, await fleetToday(tx, now))
    ) {
      throw driverInUse(
        "The driver is seated in a truck; take them off its roster before their termination date",
      );
    }
  }
  if (patch.principalId !== undefined && patch.principalId !== before.principalId) {
    if (patch.principalId !== null) await assertLinkable(tx, patch.principalId, id);
    next.principalId = patch.principalId;
  }
  const terminalId = patch.terminalId === undefined ? before.terminalId : patch.terminalId;
  const moving = terminalId !== before.terminalId;
  // Moved to, or restored onto, a terminal: it must be active.
  if (terminalId !== null && (moving || restoring)) await terminalFor(tx, terminalId, true);
  if (moving) next.terminalId = terminalId;
  const fleetId = patch.fleetId === undefined ? before.fleetId : patch.fleetId;
  if (fleetId !== null && (fleetId !== before.fleetId || restoring)) await assertFleetOpen(tx, fleetId);
  if (fleetId !== before.fleetId) next.fleetId = fleetId;
  const payPlanId = patch.payPlanId === undefined ? before.payPlanId : patch.payPlanId;
  if (payPlanId !== null && (payPlanId !== before.payPlanId || restoring))
    await assertPlanOpen(tx, payPlanId);
  if (payPlanId !== before.payPlanId) next.payPlanId = payPlanId;
  if (
    patch.settlesThroughDriverId !== undefined &&
    patch.settlesThroughDriverId !== before.settlesThroughDriverId
  ) {
    await assertSettlesThrough(tx, id, patch.settlesThroughDriverId, before.settlesThroughDriverId);
    next.settlesThroughDriverId = patch.settlesThroughDriverId;
  }
  Object.assign(next, declarations(before, patch, actor, now));
  const rates = payRateChanges(before, patch.payRates);
  Object.assign(next, rates.set);
  const contact = contactChanges(before, patch);
  const changed = Object.keys(next)
    .filter(
      (key) => !(rates.changed as string[]).includes(key) && key !== "declaredAt" && key !== "declaredBy",
    )
    .map((key) => (key === "archivedAt" ? "archived" : key));
  Object.assign(next, contact.set);
  changed.push(...contact.changed);
  if (rates.changed.length) changed.push("payRates");
  if (!changed.length) return { ...before, truckId };
  const write = () => guardLink(tx.update(driver).set(next).where(eq(driver.id, id)).returning());
  const [row] =
    next.payPlanId !== undefined || next.fleetId !== undefined
      ? await keepingFirstDays(tx, actor, [id], write, now)
      : await write();
  if (!row) throw new Error("updateDriver: update returned no row");
  fleetEvent(
    tx,
    actor,
    DRIVER_KIND,
    "updated",
    row.id,
    changePayload(DRIVER_KIND, { ...before, truckId }, { ...row, truckId }, changed),
  );
  return { ...row, truckId };
}

// False when there is no such driver. A driver with history (a seat, later a
// trip) cannot be deleted: 409 driver-in-use.
export async function deleteDriver(tx: Tx, actor: SignedIn, id: string): Promise<boolean> {
  await lockFleet(tx);
  let gone: { id: string; name: string } | undefined;
  try {
    [gone] = await tx.delete(driver).where(eq(driver.id, id)).returning({ id: driver.id, name: driver.name });
  } catch (err) {
    if (pgErrorOf(err).code === FOREIGN_KEY_VIOLATION) {
      throw driverInUse(
        "The driver has history (a truck seat, a trip or hours entered); archive them instead",
      );
    }
    throw err;
  }
  if (!gone) return false;
  fleetEvent(tx, actor, DRIVER_KIND, "deleted", gone.id, { name: gone.name });
  return true;
}

// Spelled out with table names: drizzle leaves columns unqualified in a
// subquery, where "id" would be the seat's.
const currentTruck = sql<string | null>`(select s.truck_id from truck_seat s
  where s.driver_id = driver.id and s.unseated_at is null)`;

export async function findDriver(db: Pick<Tx, "select">, id: string): Promise<DriverWithSeat | undefined> {
  const [row] = await db.select({ row: driver, truckId: currentTruck }).from(driver).where(eq(driver.id, id));
  return row ? { ...row.row, truckId: row.truckId } : undefined;
}

// A LIKE pattern that matches the text given anywhere, literally.
const containing = (text: string) => `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

// Paid by a plan: their own, else their fleet's, else the company's, as
// src/payPlans/resolve.ts decides it for one driver.
const paidBy = (planId: string) => sql`coalesce(driver.pay_plan_id,
  (select f.pay_plan_id from fleet f where f.id = driver.fleet_id),
  (select p.id from pay_plan p where p.is_default)) = ${planId}`;

// What the list can be sorted by (src/http/sorting.ts).
const DRIVER_SORTS = {
  name: [naturally(driver.name)],
  licenseExpiresOn: [byDay(driver.licenseExpiresOn)],
  medicalCardExpiresOn: [byDay(driver.medicalCardExpiresOn)],
};

export async function listDrivers(
  db: Pick<Tx, "select">,
  q: Paging &
    Place & {
      archived: "false" | "true" | "any";
      q?: string | undefined;
      terminalId?: string | undefined;
      fleetId?: string | undefined;
      payPlanId?: string | undefined;
      classification?: string | undefined;
    },
): Promise<Listed<DriverWithSeat>> {
  const filters = and(
    q.archived === "false" ? isNull(driver.archivedAt) : undefined,
    q.archived === "true" ? isNotNull(driver.archivedAt) : undefined,
    q.q ? ilike(driver.name, containing(q.q)) : undefined,
    q.terminalId ? eq(driver.terminalId, q.terminalId) : undefined,
    q.fleetId ? eq(driver.fleetId, q.fleetId) : undefined,
    q.payPlanId ? paidBy(q.payPlanId) : undefined,
    q.classification ? eq(driver.classification, q.classification) : undefined,
  );
  const by = sorting(driver.id, DRIVER_SORTS, q);
  const rows = await db
    .select({ row: driver, truckId: currentTruck, key: by.key })
    .from(driver)
    .where(and(filters, by.after))
    .orderBy(...by.by)
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return {
    rows: rows.map((r) => ({ ...r.row, truckId: r.truckId })),
    total: await countOf(db, q, driver, filters),
    ...sortedBy(q, rows),
  };
}

// The driver a principal is linked to, for :self reach. An archived driver
// links to nothing.
export async function driverProfileIdFor(db: Db, principalId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: driver.id })
    .from(driver)
    .where(and(eq(driver.principalId, principalId), isNull(driver.archivedAt)));
  return row?.id ?? null;
}
