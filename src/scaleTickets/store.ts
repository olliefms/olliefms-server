import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import { rosterAt } from "../assets/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  type AxleGroupKind,
  complianceRecord,
  document,
  documentLink,
  driver,
  type ExpensePayer,
  expense,
  load,
  loadStop,
  type ScaleKind,
  scaleTicket,
  scaleTicketAxleGroup,
  scaleTicketTrailer,
  trailer,
  trailerHitch,
  trip,
  tripStop,
  tripTrailer,
  truck,
} from "../db/schema/index.js";
import { holdInvoiceEvidence } from "../documents/evidence.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { createExpense, type ExpenseWriter, seatedNear, truckAt } from "../expenses/store.js";
import { assertFeature } from "../features/gate.js";
import { fleetZone } from "../fleet/common.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Listed, nothingListed, type Paging } from "../http/pagination.js";
import { Problem, scaleTicketExists, scaleTicketState } from "../http/problems.js";
import { limitRecent } from "../http/recentLimit.js";
import { raiseNotification } from "../notifications/raise.js";
import { type AxleGroup, checkWeights, type WeightVerdict } from "./weights.js";

// Every write to scale tickets, and their reads (docs/STATE_MACHINES.md
// section 47). A ticket says what a scale printed; whether that is legal, and
// what to move, is worked out when read (weights.ts). A ticket is corrected or
// voided with a reason, never deleted. Each write locks the ticket's row and
// queues one event.

export const SCALE_TICKET_KIND = "scale_ticket" as const;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const FUTURE_SLACK_MS = 15 * MINUTE;
// How far apart a trip's or truck's times and a weighing may be and still
// belong together, for a :self caller.
const NEAR_MS = DAY;
// An empty weight older than this no longer says what the truck weighs empty.
const EMPTY_GOOD_FOR_MS = 365 * DAY;
// Only a fresh weighing is worth a notice.
const NOTIFY_WITHIN_MS = DAY;
const MOST_GROSS_LBS = 400_000;
// How far the axle groups' sum may be from the gross.
const SUM_TOLERANCE = 0.02;

type TicketRow = typeof scaleTicket.$inferSelect;
export type ScaleTicketRecord = TicketRow & {
  trailerIds: string[];
  axleGroups: AxleGroup[];
  documentIds: string[];
  // The live ticket that weighed this one again.
  reweighedById: string | null;
  // The trip's own drivers and truck, for reach.
  crew: Array<string | null>;
  tripTruckId: string | null;
  weights: WeightVerdict;
};

export type AxleGroupInput = {
  kind: AxleGroupKind;
  axles?: number | undefined;
  weightLbs: number;
  spreadFeet?: number | null | undefined;
  gapFeet?: number | null | undefined;
};

export type ScaleTicketFields = {
  truckId?: string | undefined;
  driverId?: string | null | undefined;
  tripId?: string | null | undefined;
  trailerIds?: string[] | undefined;
  weighedAt?: Date | undefined;
  loaded?: boolean | undefined;
  scaleKind?: ScaleKind | undefined;
  scaleCompany?: string | null | undefined;
  scaleNumber?: string | null | undefined;
  ticketNumber?: string | null | undefined;
  city?: string | null | undefined;
  state?: string | null | undefined;
  grossLbs?: number | undefined;
  axleGroups?: AxleGroupInput[] | undefined;
  reweighOfId?: string | null | undefined;
  expenseId?: string | null | undefined;
  notes?: string | null | undefined;
  documentIds?: string[] | undefined;
};

export type ScaleTicketInput = ScaleTicketFields & {
  fee?: { amount: number; paidBy: ExpensePayer } | undefined;
};

// Whose tickets a :self caller writes; null for one who writes any.
export type Own = { driverId: string } | { truckId: string } | null;

// How the store hears what the caller may do; the routes ask the policy.
export type TicketWriter = {
  actor: SignedIn;
  own: Own;
  mayAttach: (tx: Tx, documentId: string) => Promise<boolean>;
  mayRead: (row: ScaleTicketRecord) => boolean;
  mayLinkExpense: (row: typeof expense.$inferSelect) => boolean;
  // Who records the fee on the expense ledger; asked only when there is one.
  expenseWriter: () => ExpenseWriter;
};

const badInput = (path: string, message: string) =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: [{ path, message }],
  });
const unavailable = (path: string, detail: string) =>
  new Problem(422, "link-unavailable", "Unprocessable Content", detail, {
    errors: [{ path, message: detail }],
  });

// ---- what the ticket is about ----

// The trip a driver or truck was on at a moment: dispatched by then, not yet
// finished or cancelled; the latest dispatched when two overlap.
async function tripAt(
  tx: Pick<Tx, "select">,
  who: { driverId?: string | undefined; truckId?: string | undefined },
  at: Date,
): Promise<string | null> {
  if (!who.driverId && !who.truckId) return null;
  const moment = at.toISOString();
  const [row] = await tx
    .select({ id: trip.id })
    .from(trip)
    .where(
      and(
        who.driverId ? or(eq(trip.driverId, who.driverId), eq(trip.coDriverId, who.driverId)) : undefined,
        who.truckId ? eq(trip.truckId, who.truckId) : undefined,
        sql`${trip.dispatchedAt} <= ${moment}`,
        sql`coalesce(${trip.completedAt}, ${trip.cancelledAt}, 'infinity'::timestamptz) >= ${moment}`,
      ),
    )
    .orderBy(desc(trip.dispatchedAt))
    .limit(1);
  return row?.id ?? null;
}

const trailersOfTrip = async (tx: Pick<Tx, "select">, tripId: string) =>
  (
    await tx
      .select({ id: tripTrailer.trailerId })
      .from(tripTrailer)
      .where(eq(tripTrailer.tripId, tripId))
      .orderBy(asc(tripTrailer.position))
  ).map((r) => r.id);

// The trailers hooked to a truck at any time in a span, front to back.
async function hookedDuring(tx: Pick<Tx, "select">, truckId: string, from: Date, to: Date) {
  const rows = await tx
    .select({ id: trailerHitch.trailerId })
    .from(trailerHitch)
    .where(
      and(
        eq(trailerHitch.truckId, truckId),
        sql`${trailerHitch.hookedAt} <= ${to.toISOString()}`,
        or(isNull(trailerHitch.droppedAt), sql`${trailerHitch.droppedAt} > ${from.toISOString()}`),
      ),
    )
    .orderBy(asc(trailerHitch.position), asc(trailerHitch.hookedAt));
  return [...new Set(rows.map((r) => r.id))];
}

// The trailers behind the trip's truck at that moment. The trip's list says so,
// unless the truck's trailers changed since it was dispatched: a picked trailer
// is on the trip before it is hooked (docs/design/trip-trailers.md).
async function pulledOnTrip(tx: Tx, t: typeof trip.$inferSelect, truckId: string, at: Date) {
  const listed = await trailersOfTrip(tx, t.id);
  if (t.dispatchedAt === null) return listed;
  const since = t.dispatchedAt;
  const changes = await tx
    .select({ droppedAt: trailerHitch.droppedAt })
    .from(trailerHitch)
    .where(
      and(
        eq(trailerHitch.truckId, truckId),
        or(gt(trailerHitch.hookedAt, since), gt(trailerHitch.droppedAt, since)),
      ),
    );
  if (!changes.length) return listed;
  const hooked = (await hookedDuring(tx, truckId, at, at)).slice(0, 3);
  // Nothing hooked and nothing dropped yet: the records began later.
  const dropped = changes.some((c) => c.droppedAt !== null && c.droppedAt > since && c.droppedAt <= at);
  return hooked.length || dropped ? hooked : listed;
}

type Subject = { truckId: string; driverId: string | null; tripId: string | null; trailerIds: string[] };

// Each record named exists; for a :self caller each one it names is its own.
async function checkSubject(
  tx: Tx,
  own: Own,
  s: Subject,
  weighedAt: Date,
  named: { truck: boolean; driver: boolean; trip: boolean; trailers: boolean },
) {
  const [t] = s.tripId ? await tx.select().from(trip).where(eq(trip.id, s.tripId)) : [];
  if (named.trip && s.tripId) {
    const mine =
      own === null ||
      (t !== undefined &&
        ("truckId" in own
          ? t.truckId === own.truckId
          : t.driverId === own.driverId || t.coDriverId === own.driverId));
    if (!t || !mine) throw unavailable("tripId", own ? "Not one of your trips" : `No trip ${s.tripId}`);
  }
  if (named.driver && s.driverId) {
    const [d] = await tx.select({ id: driver.id }).from(driver).where(eq(driver.id, s.driverId));
    if (!d) throw unavailable("driverId", `No driver ${s.driverId}`);
  }
  if (named.truck) {
    const [u] = await tx.select({ id: truck.id }).from(truck).where(eq(truck.id, s.truckId));
    const day = weighedAt.toISOString().slice(0, 10);
    const mine =
      own === null ||
      ("truckId" in own
        ? s.truckId === own.truckId
        : s.truckId === t?.truckId || (await seatedNear(tx, own.driverId, s.truckId, day)));
    if (!u || !mine) {
      throw unavailable("truckId", own ? "Not a truck you were in around that day" : `No truck ${s.truckId}`);
    }
  }
  if (named.trailers && s.trailerIds.length) {
    const found = await tx.select({ id: trailer.id }).from(trailer).where(inArray(trailer.id, s.trailerIds));
    const allowed = own
      ? new Set([
          ...(s.tripId ? await trailersOfTrip(tx, s.tripId) : []),
          ...(await hookedDuring(
            tx,
            s.truckId,
            new Date(weighedAt.getTime() - NEAR_MS),
            new Date(weighedAt.getTime() + NEAR_MS),
          )),
        ])
      : null;
    for (const id of s.trailerIds) {
      if (!found.some((f) => f.id === id) || (allowed && !allowed.has(id))) {
        throw unavailable(
          "trailerIds",
          allowed ? "Not a trailer the truck pulled around that day" : `No trailer ${id}`,
        );
      }
    }
  }
}

// ---- weights ----

const RANK: Record<AxleGroupKind, number> = { steer: 0, drive: 1, trailer: 2 };

// The axle groups in full: axles left out are one steer axle, the truck's
// other axles (two when its record doesn't say) and two trailer axles. With
// two trailer groups or more (doubles) each says how many it has.
async function axleGroupsOf(
  tx: Pick<Tx, "select">,
  truckId: string,
  input: AxleGroupInput[],
  // The groups are another truck's: a spread does not outlive a count of one.
  moved = false,
) {
  const [u] = await tx.select({ axles: truck.axles }).from(truck).where(eq(truck.id, truckId));
  const known = u?.axles && u.axles > 1 ? Math.min(u.axles - 1, 6) : null;
  const usual: Record<AxleGroupKind, number> = { steer: 1, drive: known ?? 2, trailer: 2 };
  const doubles = input.filter((g) => g.kind === "trailer").length > 1;
  const groups: AxleGroup[] = input.map((g) => ({
    kind: g.kind,
    axles: g.axles ?? usual[g.kind],
    axlesFrom: g.axles ? "given" : g.kind === "drive" && known ? "truck" : "assumed",
    weightLbs: g.weightLbs,
    spreadFeet: g.spreadFeet ?? null,
    gapFeet: g.gapFeet ?? null,
  }));
  if (moved) for (const g of groups) if (g.axles === 1) g.spreadFeet = null;
  groups.forEach((g, i) => {
    const before = groups[i - 1];
    if (doubles && g.kind === "trailer" && g.axlesFrom !== "given") {
      throw badInput(`axleGroups.${i}.axles`, "with several trailer groups, say how many axles each has");
    }
    if (before && RANK[g.kind] < RANK[before.kind]) {
      throw badInput(`axleGroups.${i}.kind`, "groups go front to back: steer, drive, trailer");
    }
    if (before && g.kind === "steer") throw badInput(`axleGroups.${i}.kind`, "a truck has one steer group");
    if (i === 0 && g.gapFeet !== null) {
      throw badInput("axleGroups.0.gapFeet", "the first group has none before it");
    }
    if (g.axles === 1 && g.spreadFeet !== null) {
      throw badInput(`axleGroups.${i}.spreadFeet`, "one axle has no spread");
    }
  });
  return groups;
}

const sumOf = (groups: AxleGroup[]) => groups.reduce((n, g) => n + g.weightLbs, 0);

// The groups cover the whole truck, so they add up to the gross (SC3).
function checkWhole(grossLbs: number, groups: AxleGroup[], trailerIds: string[]) {
  if (grossLbs > MOST_GROSS_LBS) throw badInput("axleGroups", `add up to more than ${MOST_GROSS_LBS} lb`);
  if (!groups.length) return;
  const has = (kind: AxleGroupKind) => groups.some((g) => g.kind === kind);
  if (!has("steer") || !has("drive")) {
    throw badInput("axleGroups", "give every axle group, steer and drive included, or only the gross");
  }
  if (trailerIds.length && !has("trailer")) {
    throw badInput("axleGroups", "the trailer's axles are missing; send trailerIds [] for a bobtail");
  }
  const sum = sumOf(groups);
  if (Math.abs(sum - grossLbs) > grossLbs * SUM_TOLERANCE) {
    throw badInput(
      "axleGroups",
      `the axle weights add up to ${sum} lb, not the gross of ${grossLbs} lb; give every group, or none`,
    );
  }
}

const weightsOf = (row: { grossLbs: number }, axleGroups: AxleGroup[]) =>
  checkWeights({ grossLbs: row.grossLbs, axleGroups });

async function writeChildren(tx: Tx, id: string, groups?: AxleGroup[], trailerIds?: string[]) {
  if (groups) {
    await tx.delete(scaleTicketAxleGroup).where(eq(scaleTicketAxleGroup.scaleTicketId, id));
    if (groups.length) {
      await tx
        .insert(scaleTicketAxleGroup)
        .values(groups.map((g, position) => ({ ...g, scaleTicketId: id, position })));
    }
  }
  if (trailerIds) {
    await tx.delete(scaleTicketTrailer).where(eq(scaleTicketTrailer.scaleTicketId, id));
    if (trailerIds.length) {
      await tx
        .insert(scaleTicketTrailer)
        .values(trailerIds.map((trailerId, position) => ({ scaleTicketId: id, trailerId, position })));
    }
  }
}

// ---- reweighs, fees and documents ----

const checkPair = (first: Pick<TicketRow, "truckId" | "weighedAt">, again: typeof first) => {
  if (first.truckId !== again.truckId) {
    throw unavailable("reweighOfId", "A reweigh is of the same truck");
  }
  if (first.weighedAt >= again.weighedAt) {
    throw unavailable("reweighOfId", "A reweigh comes after the ticket it weighs again");
  }
};

// The ticket weighed again, share locked so that it is not voided meanwhile.
async function checkReweigh(
  tx: Tx,
  w: TicketWriter,
  id: string,
  again: Pick<TicketRow, "truckId" | "weighedAt">,
) {
  await tx.select({ id: scaleTicket.id }).from(scaleTicket).where(eq(scaleTicket.id, id)).for("share");
  const first = await findScaleTicket(tx, id);
  if (!first || !w.mayRead(first)) throw unavailable("reweighOfId", `No scale ticket ${id}`);
  if (first.voidedAt) throw scaleTicketState("The ticket weighed again is voided");
  checkPair(first, again);
}

async function checkExpense(tx: Tx, w: TicketWriter, id: string) {
  const [row] = await tx.select().from(expense).where(eq(expense.id, id));
  if (!row || !w.mayLinkExpense(row)) throw unavailable("expenseId", `No expense ${id}`);
  if (row.category !== "scale" || row.voidedAt) {
    throw unavailable("expenseId", "Only a scale expense that is not voided pays for a weighing");
  }
}

// Replace the ticket's papers with these, each one the caller can read and
// not archived.
async function setDocuments(tx: Tx, w: TicketWriter, id: string, ids: string[]) {
  const wanted = [...new Set(ids)];
  const current = await tx
    .select({ id: documentLink.id, documentId: documentLink.documentId, archivedAt: document.archivedAt })
    .from(documentLink)
    .innerJoin(document, eq(document.id, documentLink.documentId))
    .where(eq(documentLink.scaleTicketId, id));
  const have = new Set(current.map((l) => l.documentId));
  const added = wanted.filter((d) => !have.has(d));
  for (const docId of added) {
    const [doc] = await tx
      .select({ archivedAt: document.archivedAt })
      .from(document)
      .where(eq(document.id, docId));
    if (!doc || doc.archivedAt !== null || !(await w.mayAttach(tx, docId))) {
      throw unavailable("documentIds", `No document ${docId}`);
    }
  }
  // An archived paper is not listed on the ticket, so leaving it out unlinks nothing.
  const gone = current
    .filter((l) => l.archivedAt === null && !wanted.includes(l.documentId))
    .map((l) => l.id);
  if (gone.length) await tx.delete(documentLink).where(inArray(documentLink.id, gone));
  if (added.length) {
    await tx.insert(documentLink).values(added.map((documentId) => ({ documentId, scaleTicketId: id })));
  }
}

// ---- writes ----

// Two entries of one paper, or two reweighs of one ticket, meet at a unique index.
function rethrow(err: unknown): never {
  const { code, constraint } = pgErrorOf(err);
  if (code === UNIQUE_VIOLATION && constraint === "scale_ticket_number_live") {
    throw scaleTicketExists("A ticket with this number from this scale is already entered");
  }
  if (code === UNIQUE_VIOLATION && constraint === "scale_ticket_reweigh_once") {
    throw scaleTicketState("That ticket was already weighed again; name the later ticket");
  }
  throw err;
}

function checkTime(at: Date, now: Date) {
  if (at.getTime() > now.getTime() + FUTURE_SLACK_MS) {
    throw badInput("weighedAt", "must not be in the future");
  }
}

const COLUMNS = [
  "truckId",
  "driverId",
  "tripId",
  "weighedAt",
  "loaded",
  "scaleKind",
  "scaleCompany",
  "scaleNumber",
  "ticketNumber",
  "city",
  "state",
  "grossLbs",
  "reweighOfId",
  "expenseId",
  "notes",
] as const;

const overOf = (r: ScaleTicketRecord) =>
  r.weights.checks.filter((c) => c.overLbs > 0).sort((a, b) => b.overLbs - a.overLbs)[0];

// The office hears of a truck weighed over in the last day (SC12), once.
async function notifyOver(tx: Tx, r: ScaleTicketRecord, now: Date) {
  const worst = overOf(r);
  if (!worst || r.voidedAt || r.weighedAt.getTime() < now.getTime() - NOTIFY_WITHIN_MS) return;
  const [u] = await tx.select({ n: truck.unitNumber }).from(truck).where(eq(truck.id, r.truckId));
  const [t] = r.tripId ? await tx.select({ n: trip.tripNumber }).from(trip).where(eq(trip.id, r.tripId)) : [];
  const names = r.axleGroups.slice(worst.from ?? 0, (worst.to ?? -1) + 1).map((g) => g.kind);
  raiseNotification(tx, {
    type: "scale_ticket.overweight",
    entity: { kind: SCALE_TICKET_KIND, id: r.id },
    data: {
      scaleTicketId: r.id,
      truckNumber: u?.n ?? null,
      tripId: r.tripId,
      tripNumber: t?.n ?? null,
      over: worst.scope === "gross" ? "gross" : [...new Set(names)].join(" and "),
      weightLbs: worst.weightLbs,
      limitLbs: worst.limitLbs,
      overLbs: worst.overLbs,
    },
    target: { kind: "holders" },
    key: `scale_ticket.overweight:${r.id}`,
  });
}

// Enter a ticket. What is left out fills in from the moment it was weighed
// (SC8): the trip the driver or truck was on, that trip's truck, driver and
// trailers, else the truck the driver sat in and what was hooked to it.
// A driver's or a truck device's.
export const OWN_TICKETS_PER_HOUR = 30;

export async function createScaleTicket(
  tx: Tx,
  w: TicketWriter,
  input: ScaleTicketInput,
  now = new Date(),
): Promise<ScaleTicketRecord> {
  // One over a limit tells the office.
  if (w.own !== null) {
    await limitRecent(tx, {
      key: `scale_ticket:${w.actor.principalId}`,
      what: "scale tickets from one caller",
      max: OWN_TICKETS_PER_HOUR,
      seconds: 3600,
      made: sql`select created_at as at from ${scaleTicket} where created_by = ${w.actor.principalId}`,
    });
  }
  const weighedAt = input.weighedAt ?? now;
  checkTime(weighedAt, now);
  const own = w.own;
  const ownDriver = own && "driverId" in own ? own.driverId : undefined;
  const ownTruck = own && "truckId" in own ? own.truckId : undefined;
  let truckId = input.truckId ?? ownTruck;
  let driverId = ownDriver ?? input.driverId ?? null;
  const onBehalfOf = ownTruck ? await rosterAt(tx, ownTruck, weighedAt) : null;
  if (driverId === null && onBehalfOf?.length === 1) driverId = onBehalfOf[0] ?? null;
  const tripId =
    input.tripId !== undefined
      ? input.tripId
      : await tripAt(tx, { driverId: ownDriver ?? input.driverId ?? undefined, truckId }, weighedAt);
  const [t] = tripId ? await tx.select().from(trip).where(eq(trip.id, tripId)) : [];
  truckId ??= t?.truckId ?? (driverId ? ((await truckAt(tx, driverId, weighedAt)) ?? undefined) : undefined);
  if (!truckId) throw badInput("truckId", "name the truck: no trip or seat says which it was");
  if (input.driverId === undefined && driverId === null && t && !t.coDriverId && t.truckId === truckId) {
    driverId = t.driverId;
  }
  let trailerIds = input.trailerIds;
  if (!trailerIds && t && t.truckId === truckId) trailerIds = await pulledOnTrip(tx, t, truckId, weighedAt);
  if (!trailerIds?.length && input.trailerIds === undefined) {
    trailerIds = (await hookedDuring(tx, truckId, weighedAt, weighedAt)).slice(0, 3);
  }
  trailerIds ??= [];
  await checkSubject(tx, own, { truckId, driverId, tripId, trailerIds }, weighedAt, {
    truck: input.truckId !== undefined,
    driver: input.driverId !== undefined,
    trip: input.tripId !== undefined,
    trailers: input.trailerIds !== undefined,
  });
  const groups = await axleGroupsOf(tx, truckId, input.axleGroups ?? []);
  const grossLbs = input.grossLbs ?? sumOf(groups);
  if (!grossLbs) throw badInput("grossLbs", "give the gross weight, or every axle group's");
  checkWhole(grossLbs, groups, trailerIds);
  if (input.reweighOfId) await checkReweigh(tx, w, input.reweighOfId, { truckId, weighedAt });
  if (input.fee && input.expenseId) throw badInput("fee", "give a fee or an expenseId, not both");
  if (input.expenseId) await checkExpense(tx, w, input.expenseId);
  let expenseId = input.expenseId ?? null;
  if (input.fee) {
    // The fee would be an expense nobody looks at.
    await assertFeature(tx, "expenses");
    const writer = w.expenseWriter();
    const paid = await createExpense(
      tx,
      writer,
      {
        category: "scale",
        amount: input.fee.amount,
        paidBy: input.fee.paidBy,
        incurredAt: weighedAt,
        vendor: input.scaleCompany ?? null,
        tripId,
        // A driver's own expense finds the truck they sat in by itself.
        ...(writer.ownDriverId === null ? { truckId, driverId } : {}),
        documentIds: input.documentIds,
      },
      now,
    );
    expenseId = paid.id;
  }
  let created: { id: string } | undefined;
  try {
    [created] = await tx
      .insert(scaleTicket)
      .values({
        truckId,
        driverId,
        tripId,
        weighedAt,
        loaded: input.loaded ?? true,
        scaleKind: input.scaleKind ?? "public",
        scaleCompany: input.scaleCompany ?? null,
        scaleNumber: input.scaleNumber ?? null,
        ticketNumber: input.ticketNumber ?? null,
        city: input.city ?? null,
        state: input.state ?? null,
        grossLbs,
        reweighOfId: input.reweighOfId ?? null,
        expenseId,
        notes: input.notes ?? null,
        createdBy: w.actor.principalId,
        onBehalfOf,
      })
      .returning({ id: scaleTicket.id });
  } catch (err) {
    rethrow(err);
  }
  if (!created) throw new Error("createScaleTicket: insert returned no row");
  await writeChildren(tx, created.id, groups, trailerIds);
  if (input.documentIds?.length) await setDocuments(tx, w, created.id, input.documentIds);
  const record = (await findScaleTicket(tx, created.id)) as ScaleTicketRecord;
  writeEvent(tx, {
    type: `${SCALE_TICKET_KIND}.created`,
    entityKind: SCALE_TICKET_KIND,
    entityId: record.id,
    actor: w.actor,
    payload: {
      truckId,
      driverId,
      tripId,
      grossLbs,
      verdict: record.weights.verdict,
      ...(onBehalfOf ? { onBehalfOf, ...(onBehalfOf.length ? {} : { unattributed: true }) } : {}),
    },
  });
  await notifyOver(tx, record, now);
  return record;
}

async function lockTicket(tx: Tx, id: string) {
  const [row] = await tx.select().from(scaleTicket).where(eq(scaleTicket.id, id)).for("update");
  return row;
}

// Change exactly the fields named; axle groups, trailers and documents, when
// given, replace the list. A voided ticket is not changed.
export async function updateScaleTicket(
  tx: Tx,
  w: TicketWriter,
  id: string,
  patch: ScaleTicketFields,
  now = new Date(),
): Promise<ScaleTicketRecord | undefined> {
  const before = await lockTicket(tx, id);
  const was = before && (await findScaleTicket(tx, id));
  if (!was) return undefined;
  if (was.voidedAt) throw scaleTicketState("A voided scale ticket is not changed");
  const same = (a: unknown, b: unknown) =>
    a instanceof Date && b instanceof Date
      ? a.getTime() === b.getTime()
      : JSON.stringify(a) === JSON.stringify(b);
  const set: Record<string, unknown> = {};
  for (const key of COLUMNS) {
    if (patch[key] !== undefined && !same(patch[key], was[key])) set[key] = patch[key];
  }
  if (set.weighedAt) checkTime(patch.weighedAt as Date, now);
  // Another truck than the trip's is on another trip, or none.
  if (set.truckId && was.tripId && patch.tripId === undefined && set.truckId !== was.tripTruckId) {
    throw badInput("tripId", "the ticket's trip has another truck: name the trip too, or null for none");
  }
  // A device's entry is for whoever was seated in its truck then.
  if (was.onBehalfOf && (set.weighedAt || set.truckId)) {
    const at = patch.weighedAt ?? was.weighedAt;
    const seated = await rosterAt(tx, patch.truckId ?? was.truckId, at);
    if (!same(seated, was.onBehalfOf)) {
      const theirs = was.driverId === null || was.onBehalfOf.includes(was.driverId);
      const driverId = (seated.length === 1 && seated[0]) || null;
      set.onBehalfOf = seated;
      if (
        patch.driverId === undefined &&
        theirs &&
        !seated.includes(was.driverId ?? "") &&
        driverId !== was.driverId
      )
        set.driverId = driverId;
    }
  }
  const next = { ...was, ...set } as ScaleTicketRecord;
  const trailerIds = patch.trailerIds ?? was.trailerIds;
  await checkSubject(tx, w.own, { ...next, trailerIds }, next.weighedAt, {
    // Another time is checked against where a :self caller was then.
    truck: "truckId" in set || (w.own !== null && "weighedAt" in set),
    driver: patch.driverId !== undefined && "driverId" in set,
    trip: "tripId" in set,
    trailers:
      (patch.trailerIds !== undefined && !same(patch.trailerIds, was.trailerIds)) ||
      (w.own !== null && "weighedAt" in set),
  });
  // Axle counts not given on the ticket follow the truck.
  const input =
    patch.axleGroups ??
    (set.truckId
      ? was.axleGroups.map((g) => ({ ...g, axles: g.axlesFrom === "given" ? g.axles : undefined }))
      : undefined);
  const groups = input && (await axleGroupsOf(tx, next.truckId, input, patch.axleGroups === undefined));
  // A gross that was the axle groups' sum stays so.
  if (patch.axleGroups?.length && patch.grossLbs === undefined && groups) {
    const sum = sumOf(groups);
    if (was.grossLbs === sumOf(was.axleGroups) && sum !== was.grossLbs) {
      set.grossLbs = sum;
      next.grossLbs = sum;
    }
  }
  const groupsChanged = groups !== undefined && !same(groups, was.axleGroups);
  const trailersChanged = patch.trailerIds !== undefined && !same(patch.trailerIds, was.trailerIds);
  const docsChanged =
    patch.documentIds !== undefined &&
    !same([...new Set(patch.documentIds)].sort(), [...was.documentIds].sort());
  const changed = [
    ...Object.keys(set),
    ...(groupsChanged ? ["axleGroups"] : []),
    ...(trailersChanged ? ["trailerIds"] : []),
    ...(docsChanged ? ["documentIds"] : []),
  ];
  if (!changed.length) return was;
  if (set.grossLbs || groupsChanged || trailersChanged) {
    checkWhole(next.grossLbs, groups ?? was.axleGroups, trailerIds);
  }
  if (next.reweighOfId && ["reweighOfId", "truckId", "weighedAt"].some((k) => k in set)) {
    if (next.reweighOfId === id) throw unavailable("reweighOfId", "A ticket is not its own reweigh");
    await checkReweigh(tx, w, next.reweighOfId, next);
  }
  if (was.reweighedById && ("truckId" in set || "weighedAt" in set)) {
    const [again] = await tx.select().from(scaleTicket).where(eq(scaleTicket.id, was.reweighedById));
    if (again) checkPair(next, again);
  }
  if (set.expenseId) await checkExpense(tx, w, set.expenseId as string);
  // Its papers go where its trip does: neither change takes one off an invoiced load.
  const papers =
    "tripId" in set || docsChanged
      ? await tx
          .select({ id: documentLink.documentId })
          .from(documentLink)
          .where(eq(documentLink.scaleTicketId, id))
      : [];
  const evidenceHeld = await holdInvoiceEvidence(
    tx,
    papers.map((d) => d.id),
    { tripId: patch.tripId },
  );
  try {
    await tx
      .update(scaleTicket)
      .set({ ...set, updatedAt: now })
      .where(eq(scaleTicket.id, id));
  } catch (err) {
    rethrow(err);
  }
  await writeChildren(
    tx,
    id,
    groupsChanged ? groups : undefined,
    trailersChanged ? patch.trailerIds : undefined,
  );
  if (docsChanged && patch.documentIds) await setDocuments(tx, w, id, patch.documentIds);
  await evidenceHeld();
  const record = (await findScaleTicket(tx, id)) as ScaleTicketRecord;
  writeEvent(tx, {
    type: `${SCALE_TICKET_KIND}.updated`,
    entityKind: SCALE_TICKET_KIND,
    entityId: id,
    actor: w.actor,
    payload: changePayload(SCALE_TICKET_KIND, was, record, changed),
  });
  if (!overOf(was) || set.weighedAt) await notifyOver(tx, record, now);
  return record;
}

// Void a ticket, with a reason: it stays, and counts for nothing. The fee
// stays on the ledger. A voided one is left as it is.
export async function voidScaleTicket(
  tx: Tx,
  actor: SignedIn,
  id: string,
  reason: string,
  now = new Date(),
): Promise<ScaleTicketRecord | undefined> {
  const before = await lockTicket(tx, id);
  const was = before && (await findScaleTicket(tx, id));
  if (!was || was.voidedAt) return was;
  if (was.reweighedById) {
    throw scaleTicketState("A later ticket weighed this one again; void or change that one first");
  }
  // Its papers stay on it, but stop counting for the trip's load.
  const papers = await tx
    .select({ id: documentLink.documentId })
    .from(documentLink)
    .where(eq(documentLink.scaleTicketId, id));
  const evidenceHeld = await holdInvoiceEvidence(
    tx,
    papers.map((d) => d.id),
    { requiredOnly: true },
  );
  await tx
    .update(scaleTicket)
    .set({ voidedAt: now, voidedBy: actor.principalId, voidReason: reason, updatedAt: now })
    .where(eq(scaleTicket.id, id));
  await evidenceHeld();
  const record = (await findScaleTicket(tx, id)) as ScaleTicketRecord;
  writeEvent(tx, {
    type: `${SCALE_TICKET_KIND}.voided`,
    entityKind: SCALE_TICKET_KIND,
    entityId: id,
    actor,
    payload: { ...changePayload(SCALE_TICKET_KIND, was, record, ["voided"]), reason },
  });
  return record;
}

// ---- reads ----

async function decorate(db: Pick<Tx, "select">, rows: TicketRow[]): Promise<ScaleTicketRecord[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const tripIds = [...new Set(rows.flatMap((r) => (r.tripId ? [r.tripId] : [])))];
  const groups = await db
    .select()
    .from(scaleTicketAxleGroup)
    .where(inArray(scaleTicketAxleGroup.scaleTicketId, ids))
    .orderBy(asc(scaleTicketAxleGroup.position));
  const trailers = await db
    .select()
    .from(scaleTicketTrailer)
    .where(inArray(scaleTicketTrailer.scaleTicketId, ids))
    .orderBy(asc(scaleTicketTrailer.position));
  const links = await db
    .select({ ticketId: documentLink.scaleTicketId, documentId: documentLink.documentId })
    .from(documentLink)
    .innerJoin(document, eq(document.id, documentLink.documentId))
    .where(and(inArray(documentLink.scaleTicketId, ids), isNull(document.archivedAt)))
    .orderBy(asc(documentLink.documentId));
  const again = await db
    .select({ id: scaleTicket.id, of: scaleTicket.reweighOfId })
    .from(scaleTicket)
    .where(and(inArray(scaleTicket.reweighOfId, ids), isNull(scaleTicket.voidedAt)));
  const trips = tripIds.length
    ? await db
        .select({
          id: trip.id,
          driverId: trip.driverId,
          coDriverId: trip.coDriverId,
          truckId: trip.truckId,
        })
        .from(trip)
        .where(inArray(trip.id, tripIds))
    : [];
  return rows.map((r) => {
    const axleGroups: AxleGroup[] = groups
      .filter((g) => g.scaleTicketId === r.id)
      .map((g) => ({
        kind: g.kind,
        axles: g.axles,
        axlesFrom: g.axlesFrom,
        weightLbs: g.weightLbs,
        spreadFeet: g.spreadFeet,
        gapFeet: g.gapFeet,
      }));
    const t = trips.find((x) => x.id === r.tripId);
    return {
      ...r,
      axleGroups,
      trailerIds: trailers.filter((x) => x.scaleTicketId === r.id).map((x) => x.trailerId),
      documentIds: links.filter((l) => l.ticketId === r.id).map((l) => l.documentId),
      reweighedById: again.find((a) => a.of === r.id)?.id ?? null,
      crew: t ? [t.driverId, t.coDriverId] : [],
      tripTruckId: t?.truckId ?? null,
      weights: weightsOf(r, axleGroups),
    };
  });
}

export async function findScaleTicket(
  db: Pick<Tx, "select">,
  id: string,
): Promise<ScaleTicketRecord | undefined> {
  return (await decorate(db, await db.select().from(scaleTicket).where(eq(scaleTicket.id, id))))[0];
}

export type ScaleTicketQuery = Paging & {
  after?: string | undefined;
  // Only the caller's own (reach.ts ownTickets), or none.
  own?: SQL | "none" | undefined;
  truckId?: string | undefined;
  trailerId?: string | undefined;
  driverId?: string | undefined;
  tripId?: string | undefined;
  loadId?: string | undefined;
  loaded?: boolean | undefined;
  voided?: boolean | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
};

// Oldest first, by id. A load's: those of the trips carrying it.
export async function listScaleTickets(
  db: Pick<Tx, "select">,
  q: ScaleTicketQuery,
): Promise<Listed<ScaleTicketRecord>> {
  if (q.own === "none") return nothingListed(q);
  const filters = and(
    q.own,
    q.voided ? isNotNull(scaleTicket.voidedAt) : isNull(scaleTicket.voidedAt),
    q.truckId ? eq(scaleTicket.truckId, q.truckId) : undefined,
    q.driverId ? eq(scaleTicket.driverId, q.driverId) : undefined,
    q.tripId ? eq(scaleTicket.tripId, q.tripId) : undefined,
    q.trailerId
      ? inArray(
          scaleTicket.id,
          db
            .select({ id: scaleTicketTrailer.scaleTicketId })
            .from(scaleTicketTrailer)
            .where(eq(scaleTicketTrailer.trailerId, q.trailerId)),
        )
      : undefined,
    q.loadId
      ? inArray(
          scaleTicket.tripId,
          db
            .select({ id: tripStop.tripId })
            .from(tripStop)
            .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
            .where(and(eq(loadStop.loadId, q.loadId), isNull(tripStop.skippedAt))),
        )
      : undefined,
    q.loaded === undefined ? undefined : eq(scaleTicket.loaded, q.loaded),
    q.from ? gte(scaleTicket.weighedAt, q.from) : undefined,
    q.to ? lte(scaleTicket.weighedAt, q.to) : undefined,
  );
  const rows = await db
    .select()
    .from(scaleTicket)
    .where(and(filters, q.after ? gt(scaleTicket.id, q.after) : undefined))
    .orderBy(asc(scaleTicket.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await decorate(db, rows), total: await countOf(db, q, scaleTicket, filters) };
}

// The empty ticket is there for whoever may read it.
export type Cargo = { weightLbs: number; empty: ScaleTicketRecord };
export type ScaleTicketDetail = ScaleTicketRecord & {
  cargo: Cargo | null;
  declaredLbs: number | null;
  permitIds: string[];
};

// What one ticket says beside others: the cargo's weight (SC7), the weight
// declared on the loads aboard, and, for a truck over, the permits it had.
export async function withDetail(db: Pick<Tx, "select">, row: ScaleTicketRecord): Promise<ScaleTicketDetail> {
  return {
    ...row,
    cargo: row.loaded ? await cargoOf(db, row) : null,
    declaredLbs: row.loaded && row.tripId ? await declaredOn(db, row.tripId, row.weighedAt) : null,
    permitIds: row.weights.verdict === "over" ? await overweightPermits(db, row) : [],
  };
}

async function cargoOf(db: Pick<Tx, "select">, row: ScaleTicketRecord): Promise<Cargo | null> {
  const since = new Date(row.weighedAt.getTime() - EMPTY_GOOD_FOR_MS);
  const trailers = JSON.stringify([...row.trailerIds].sort());
  // The latest empty weighing of this truck with exactly these trailers.
  const ofTicket = sql`(select coalesce(json_agg(x.trailer_id::text order by x.trailer_id::text), '[]'::json)::jsonb
    from scale_ticket_trailer x where x.scale_ticket_id = ${scaleTicket}.id)`;
  const [empty] = await db
    .select()
    .from(scaleTicket)
    .where(
      and(
        eq(scaleTicket.truckId, row.truckId),
        eq(scaleTicket.loaded, false),
        isNull(scaleTicket.voidedAt),
        gte(scaleTicket.weighedAt, since),
        lte(scaleTicket.weighedAt, row.weighedAt),
        sql`${ofTicket} = ${trailers}::jsonb`,
      ),
    )
    .orderBy(desc(scaleTicket.weighedAt), desc(scaleTicket.id))
    .limit(1);
  if (!empty || empty.grossLbs >= row.grossLbs) return null;
  const [record] = await decorate(db, [empty]);
  return record ? { weightLbs: row.grossLbs - empty.grossLbs, empty: record } : null;
}

// The declared weight of the loads aboard at a moment: picked up by then (or
// with no pickup on this trip) and not delivered. Null when it can't be told:
// a load with no weight, one partly picked up or delivered, or no stop times
// on a trip with several loads.
async function declaredOn(db: Pick<Tx, "select">, tripId: string, at: Date): Promise<number | null> {
  const stops = await db
    .select({
      loadId: loadStop.loadId,
      type: loadStop.type,
      weightLbs: load.weightLbs,
      arrived: tripStop.actualArrival,
      departed: tripStop.actualDeparture,
    })
    .from(tripStop)
    .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .innerJoin(load, eq(load.id, loadStop.loadId))
    .where(and(eq(tripStop.tripId, tripId), isNull(tripStop.skippedAt)));
  const loads = [...new Set(stops.map((s) => s.loadId))];
  const timed = stops.some((s) => s.arrived);
  if (!loads.length || (loads.length > 1 && !timed)) return null;
  let total = 0;
  let aboard = 0;
  for (const id of loads) {
    const mine = stops.filter((s) => s.loadId === id);
    const pickups = mine.filter((s) => s.type === "pickup");
    const deliveries = mine.filter((s) => s.type === "delivery");
    const picked = pickups.filter((s) => s.arrived && s.arrived <= at).length;
    const dropped = deliveries.filter((s) => s.departed && s.departed <= at).length;
    if (timed && pickups.length && !picked) continue;
    if (deliveries.length && dropped === deliveries.length) continue;
    if (dropped || (timed && picked < pickups.length)) return null;
    const weight = mine[0]?.weightLbs;
    if (!weight) return null;
    total += weight;
    aboard += 1;
  }
  return aboard ? total : null;
}

// Oversize and overweight permits in force that day for the truck, its
// trailers or the trip. Whether they cover this weight is for a person to read.
async function overweightPermits(db: Pick<Tx, "select">, row: ScaleTicketRecord): Promise<string[]> {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: await fleetZone(db) }).format(row.weighedAt);
  const rows = await db
    .select({ id: complianceRecord.id })
    .from(complianceRecord)
    .where(
      and(
        eq(complianceRecord.type, "oversize_overweight"),
        isNull(complianceRecord.archivedAt),
        or(isNull(complianceRecord.validFrom), lte(complianceRecord.validFrom, day)),
        or(isNull(complianceRecord.expiresOn), gte(complianceRecord.expiresOn, day)),
        or(
          row.tripId ? eq(complianceRecord.tripId, row.tripId) : undefined,
          and(
            isNull(complianceRecord.tripId),
            or(
              eq(complianceRecord.truckId, row.truckId),
              row.trailerIds.length ? inArray(complianceRecord.trailerId, row.trailerIds) : undefined,
            ),
          ),
        ),
      ),
    )
    .orderBy(asc(complianceRecord.id));
  return rows.map((r) => r.id);
}
