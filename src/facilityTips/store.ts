import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import { groupBy } from "../accounting/bankSuggest.js";
import { rosterAt } from "../assets/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { tenantLockPart } from "../db/locks.js";
import {
  document,
  documentLink,
  facility,
  facilityTip,
  facilityTipVote,
  loadStop,
  TIP_TOPIC_NAMES,
  TIP_TOPICS,
  type TipAnswer,
  type TipSource,
  type TipTopic,
  type TipVerdict,
  trip,
  tripStop,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { Problem, tipState } from "../http/problems.js";
import { limitRecent } from "../http/recentLimit.js";
import { raiseNotification } from "../notifications/raise.js";
import type { TripRecord, TripStopRecord } from "../trips/store.js";
import { type Standing, standingsOf, type TipStatus } from "./standing.js";

// Every write to facility tips and what people say of them, and their reads
// (docs/STATE_MACHINES.md section 53). A write locks the facility's tips, so
// those it compares with stay as they are. Nothing is deleted.

export const FACILITY_TIP_KIND = "facility_tip" as const;

// A driver's memory of a place: how long after a visit they may tell of it, so
// that a confirmation says how the place is, not how it was.
export const TELL_WITHIN_DAYS = 30;
// How long the one who left a tip may change or withdraw it.
export const OWN_TIP_WINDOW_MS = 24 * 60 * 60 * 1000;
// Tips and votes together, from one caller through the stops of trips.
export const TIPS_PER_HOUR = 60;
// The most tips of one facility a trip's answer carries.
export const TIPS_SHOWN = 100;
const TEXT_IN_NOTICE = 200;

export type TipRow = typeof facilityTip.$inferSelect;
export type TipVoteRow = typeof facilityTipVote.$inferSelect;
export type TipRecord = TipRow & {
  facilityName: string;
  facilityMovedAt: Date | null;
  votes: TipVoteRow[];
  photoIds: string[];
  standing: Standing;
  // Something about it waits for the office.
  needsReview: boolean;
};

export type TipContent = {
  topic: TipTopic;
  answer?: TipAnswer | null | undefined;
  text?: string | null | undefined;
  lat?: number | null | undefined;
  lng?: number | null | undefined;
};
export type TipPatch = {
  [K in keyof TipContent]?: TipContent[K] | undefined;
} & { checked?: true | undefined; hidden?: boolean | undefined; hiddenReason?: string | undefined };

const badInput = (path: string, message: string) =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: [{ path, message }],
  });

function checkContent(c: {
  topic: TipTopic;
  answer: string | null;
  text: string | null;
  lat: number | null;
}) {
  const answers: readonly string[] = TIP_TOPICS[c.topic].answers;
  if (c.answer !== null && !answers.includes(c.answer)) {
    throw badInput(
      "answer",
      answers.length
        ? `${c.topic} takes ${answers.join(", ")}`
        : `${c.topic} takes no answer; say it in text`,
    );
  }
  if (c.answer === null && c.text === null && c.lat === null) {
    throw badInput("text", "a tip needs an answer, a text or a place");
  }
}

// ---- who ----

// The person behind a caller: their driver record, the one driver seated in a
// tablet's truck, else the account. A driver's phone and their truck's tablet
// are one person.
export type Teller = { driverId: string | null; onBehalfOf: string[] | null; person: string };
export async function tellerOf(db: Pick<Tx, "select">, p: SignedIn, now = new Date()): Promise<Teller> {
  if (p.kind !== "device") {
    const driverId = p.driverProfileId ?? null;
    return { driverId, onBehalfOf: null, person: driverId ?? p.principalId };
  }
  const seated = await rosterAt(db, p.truckId, now);
  const driverId = seated.length === 1 ? (seated[0] as string) : null;
  return { driverId, onBehalfOf: seated, person: driverId ?? p.principalId };
}
export const personOf = (row: { driverId: string | null; createdBy: string }) =>
  row.driverId ?? row.createdBy;

const seatedPayload = (t: Teller) =>
  t.onBehalfOf ? { onBehalfOf: t.onBehalfOf, ...(t.onBehalfOf.length ? {} : { unattributed: true }) } : {};

// Whether someone who was sent to this stop may tell of it now.
export function assertBeenThere(t: TripRecord, stop: TripStopRecord, now: Date) {
  if (!t.dispatchedAt) throw tipState("Tips are for a trip that was dispatched");
  if (stop.skippedAt && !stop.actualArrival) throw tipState("The trip skipped this stop");
  const left = stop.actualDeparture ?? stop.actualArrival ?? t.completedAt ?? t.cancelledAt;
  if (left && now.getTime() - left.getTime() > TELL_WITHIN_DAYS * 86_400_000) {
    throw tipState(`A tip is left within ${TELL_WITHIN_DAYS} days of the visit`);
  }
}

const limitTeller = (tx: Tx, actor: SignedIn) =>
  limitRecent(tx, {
    key: `facility_tip:${actor.principalId}`,
    what: "tips and confirmations from one caller",
    max: TIPS_PER_HOUR,
    seconds: 3600,
    made: sql`select created_at as at from ${facilityTip} where created_by = ${actor.principalId}
      union all select at from ${facilityTipVote} where created_by = ${actor.principalId}`,
  });

// ---- reads ----

// Every tip of these facilities, hidden ones too, oldest first: how one stands
// depends on the others.
export async function tipsAt(db: Pick<Tx, "select">, facilityIds: string[]): Promise<TipRecord[]> {
  if (!facilityIds.length) return [];
  const rows = await db
    .select({ tip: facilityTip, name: facility.name, movedAt: facility.movedAt })
    .from(facilityTip)
    .innerJoin(facility, eq(facility.id, facilityTip.facilityId))
    .where(inArray(facilityTip.facilityId, facilityIds))
    .orderBy(asc(facilityTip.id));
  if (!rows.length) return [];
  const here = db
    .select({ id: facilityTip.id })
    .from(facilityTip)
    .where(inArray(facilityTip.facilityId, facilityIds));
  const votes = await db
    .select()
    .from(facilityTipVote)
    .where(inArray(facilityTipVote.tipId, here))
    .orderBy(asc(facilityTipVote.at), asc(facilityTipVote.id));
  const photos = await db
    .select({ tipId: documentLink.facilityTipId, id: document.id })
    .from(documentLink)
    .innerJoin(document, eq(document.id, documentLink.documentId))
    .where(
      and(inArray(documentLink.facilityTipId, here), isNull(document.archivedAt), eq(document.type, "photo")),
    )
    .orderBy(asc(document.id));
  const votesOf = groupBy(votes, (v) => v.tipId);
  const photosOf = groupBy(photos, (p) => p.tipId);
  const out: TipRecord[] = [];
  for (const [, group] of groupBy(rows, (r) => r.tip.facilityId)) {
    const standings = standingsOf(
      group.map(({ tip }) => ({
        ...tip,
        author: personOf(tip),
        opinions: (votesOf.get(tip.id) ?? []).map((v) => ({
          person: personOf(v),
          verdict: v.verdict,
          at: v.at,
        })),
      })),
      group[0]?.movedAt ?? null,
    );
    for (const { tip, name, movedAt } of group) {
      const standing = standings.get(tip.id) as Standing;
      out.push({
        ...tip,
        facilityName: name,
        facilityMovedAt: movedAt,
        votes: votesOf.get(tip.id) ?? [],
        photoIds: (photosOf.get(tip.id) ?? []).map((p) => p.id),
        standing,
        needsReview:
          tip.hiddenAt === null &&
          (standing.status !== "current" || (tip.topic === "hazard" && tip.checkedAt === null)),
      });
    }
  }
  return out;
}

const RANK: Record<TipStatus, number> = { current: 0, disputed: 1, outdated: 2 };

// What a driver is shown of a facility: warnings first, what nobody doubts
// before what someone does, by topic, the freshest first.
export const shownTips = (tips: TipRecord[]) =>
  tips
    .filter((t) => t.hiddenAt === null)
    .sort(
      (a, b) =>
        Number(b.topic === "hazard") - Number(a.topic === "hazard") ||
        RANK[a.standing.status] - RANK[b.standing.status] ||
        TIP_TOPIC_NAMES.indexOf(a.topic) - TIP_TOPIC_NAMES.indexOf(b.topic) ||
        b.standing.lastConfirmedAt.getTime() - a.standing.lastConfirmedAt.getTime(),
    );

export async function findTip(db: Pick<Tx, "select">, id: string): Promise<TipRecord | undefined> {
  const [at] = await db
    .select({ facilityId: facilityTip.facilityId })
    .from(facilityTip)
    .where(eq(facilityTip.id, id));
  return at && (await tipsAt(db, [at.facilityId])).find((t) => t.id === id);
}

export type TipListQuery = {
  limit: number;
  after?: string | undefined;
  facilityId?: string | undefined;
  topic?: TipTopic | undefined;
  hidden?: boolean | undefined;
  needsReview?: true | undefined;
};

const EXCLUSIVE = TIP_TOPIC_NAMES.filter((t) => TIP_TOPICS[t].exclusive);
// How many tips that might need review are judged at a time.
const REVIEW_BATCH = 200;

// For the office, oldest first by id. What needs review is worked out, not
// stored, so SQL picks every tip that might and the rest are dropped here.
export async function listTips(db: Pick<Tx, "select">, q: TipListQuery): Promise<TipRecord[]> {
  const mayNeedReview: SQL | undefined = or(
    and(eq(facilityTip.topic, "hazard"), isNull(facilityTip.checkedAt)),
    sql`exists (select 1 from ${facilityTipVote} v where v.tip_id = ${facilityTip}.id
      and v.verdict = 'outdated' and v.at >= ${facilityTip}.basis_at)`,
    sql`exists (select 1 from ${facility} f where f.id = ${facilityTip}.facility_id
      and f.moved_at > ${facilityTip}.basis_at)`,
    sql`exists (select 1 from ${facilityTip} o where o.facility_id = ${facilityTip}.facility_id
      and ${inArray(facilityTip.topic, EXCLUSIVE)} and o.topic = ${facilityTip}.topic and o.answer <> ${facilityTip}.answer and o.hidden_at is null)`,
  );
  const batch = q.needsReview ? Math.max(REVIEW_BATCH, q.limit + 1) : q.limit + 1;
  const out: TipRecord[] = [];
  let after = q.after;
  for (;;) {
    const rows = await db
      .select({ id: facilityTip.id, facilityId: facilityTip.facilityId })
      .from(facilityTip)
      .where(
        and(
          q.facilityId ? eq(facilityTip.facilityId, q.facilityId) : undefined,
          q.topic ? eq(facilityTip.topic, q.topic) : undefined,
          q.hidden ? isNotNull(facilityTip.hiddenAt) : isNull(facilityTip.hiddenAt),
          q.needsReview ? mayNeedReview : undefined,
          after ? gt(facilityTip.id, after) : undefined,
        ),
      )
      .orderBy(asc(facilityTip.id))
      .limit(batch);
    const byId = new Map(
      (await tipsAt(db, [...new Set(rows.map((r) => r.facilityId))])).map((t) => [t.id, t]),
    );
    for (const { id } of rows) {
      const tip = byId.get(id);
      if (tip && (!q.needsReview || tip.needsReview)) out.push(tip);
    }
    if (out.length > q.limit || rows.length < batch) return out.slice(0, q.limit + 1);
    after = rows.at(-1)?.id;
  }
}

// ---- writes ----

// Tip writes at one facility go one at a time. Never its row: a trip write
// holds the trip while it waits for that, and a tip needs the trip (its foreign
// key), so the two would deadlock.
async function lockTips(tx: Tx, facilityId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(${tenantLockPart(`facility_tips:${facilityId}`)})`);
}

type Reason = "hazard" | "reported" | "conflicting";

function tellOffice(tx: Tx, tip: TipRecord, reason: Reason) {
  raiseNotification(tx, {
    type: "facility_tip.review",
    entity: { kind: FACILITY_TIP_KIND, id: tip.id },
    data: {
      tipId: tip.id,
      facilityId: tip.facilityId,
      facilityName: tip.facilityName,
      topic: tip.topic,
      reason,
      text: tip.text?.slice(0, TEXT_IN_NOTICE) ?? null,
    },
    target: { kind: "holders" },
    // Once for what the tip says now, however many say the same of it.
    key: `facility_tip.review:${tip.id}:${reason}:${tip.basisAt.getTime()}`,
  });
}

const disagrees = (t: TipRecord) =>
  t.standing.status !== "outdated" && t.standing.doubts.includes("conflicting");

// A new warning reaches whoever is on the way there now, but its author.
async function warnCrews(tx: Tx, tip: TipRecord) {
  const heading = await tx
    .selectDistinct({
      id: trip.id,
      tripNumber: trip.tripNumber,
      driverId: trip.driverId,
      coDriverId: trip.coDriverId,
      truckId: trip.truckId,
    })
    .from(tripStop)
    .innerJoin(trip, eq(trip.id, tripStop.tripId))
    .leftJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .where(
      and(
        inArray(trip.status, ["dispatched", "in_transit"]),
        isNull(tripStop.actualArrival),
        isNull(tripStop.skippedAt),
        eq(sql`coalesce(${tripStop.facilityId}, ${loadStop.facilityId})`, tip.facilityId),
        tip.tripId ? ne(trip.id, tip.tripId) : undefined,
        tip.driverId ? sql`${trip.driverId} is distinct from ${tip.driverId}` : undefined,
      ),
    );
  for (const t of heading) {
    raiseNotification(tx, {
      type: "facility_tip.hazard",
      entity: { kind: FACILITY_TIP_KIND, id: tip.id },
      data: {
        tripId: t.id,
        tripNumber: t.tripNumber,
        facilityId: tip.facilityId,
        facilityName: tip.facilityName,
        text: tip.text?.slice(0, TEXT_IN_NOTICE) ?? null,
      },
      target: {
        kind: "trip",
        owners: { driverProfileIds: [t.driverId, t.coDriverId], truckId: t.truckId },
        who: "crew",
      },
      key: `facility_tip.hazard:${tip.id}:${t.id}`,
    });
  }
}

// What a person last said of the tip as it is written now.
const lastSaid = (tip: TipRecord, person: string) =>
  tip.votes.findLast((v) => personOf(v) === person && v.at >= tip.basisAt);

// Records what a person says of a tip, unless they said just that within the
// last day and nothing has put it in question since.
async function say(
  tx: Tx,
  actor: SignedIn,
  who: Teller,
  tip: TipRecord,
  said: { verdict: TipVerdict; note?: string | null | undefined; tripId: string | null },
  now: Date,
) {
  const last = lastSaid(tip, who.person);
  const again =
    last?.verdict === said.verdict &&
    !said.note &&
    now.getTime() - last.at.getTime() < 86_400_000 &&
    !tip.votes.some((v) => v.verdict !== said.verdict && v.at >= last.at) &&
    !(tip.facilityMovedAt && tip.facilityMovedAt > last.at);
  if (again) return;
  await tx.insert(facilityTipVote).values({
    tipId: tip.id,
    tripId: said.tripId,
    verdict: said.verdict,
    note: said.note ?? null,
    createdBy: actor.principalId,
    driverId: who.driverId,
    onBehalfOf: who.onBehalfOf,
    at: now,
  });
  writeEvent(tx, {
    type: `${FACILITY_TIP_KIND}.${said.verdict === "confirm" ? "confirmed" : "reported"}`,
    entityKind: FACILITY_TIP_KIND,
    entityId: tip.id,
    actor,
    payload: { facilityId: tip.facilityId, tripId: said.tripId, ...seatedPayload(who) },
  });
}

export type NewTip = TipContent & { facilityId: string; tripId: string | null; source: TipSource };

// Leaves a tip. A quick answer already given there, with nothing added, is
// that tip confirmed, or checked by the office (created false). Someone who
// changes their answer takes back the old one, their own tip or one they
// confirmed. The office's own tips count as checked. Undefined
// when there is no such facility.
export async function createTip(
  tx: Tx,
  actor: SignedIn,
  input: NewTip,
): Promise<{ tip: TipRecord; created: boolean } | undefined> {
  const content = {
    topic: input.topic,
    answer: input.answer ?? null,
    text: input.text ?? null,
    lat: input.lat ?? null,
    lng: input.lng ?? null,
  };
  checkContent(content);
  if (input.source === "crew") await limitTeller(tx, actor);
  const [at] = await tx.select({ id: facility.id }).from(facility).where(eq(facility.id, input.facilityId));
  if (!at) return undefined;
  await lockTips(tx, at.id);
  const now = new Date();
  const office = input.source === "office";
  const who = await tellerOf(tx, actor, now);
  if (content.answer !== null) {
    const same = (await tipsAt(tx, [at.id])).filter((t) => t.hiddenAt === null && t.topic === content.topic);
    const given = same.find((t) => t.answer === content.answer && t.standing.status !== "outdated");
    const bare = content.text === null && content.lat === null;
    for (const old of same) {
      const changed = old.answer !== null && old.answer !== content.answer && TIP_TOPICS[old.topic].exclusive;
      const theirs = lastSaid(old, who.person)?.verdict ?? (personOf(old) === who.person && "confirm");
      if (changed && theirs === "confirm") {
        await say(tx, actor, who, old, { verdict: "outdated", tripId: input.tripId }, now);
      }
    }
    if (given && bare && office) {
      const tip = await updateTip(tx, actor, given.id, { checked: true }, true, () => {});
      return tip && { tip, created: false };
    }
    if (given && bare) {
      await say(tx, actor, who, given, { verdict: "confirm", tripId: input.tripId }, now);
      return { tip: (await findTip(tx, given.id)) as TipRecord, created: false };
    }
  }
  const [row] = await tx
    .insert(facilityTip)
    .values({
      ...content,
      facilityId: at.id,
      tripId: input.tripId,
      source: input.source,
      basisAt: now,
      checkedAt: office ? now : null,
      checkedBy: office ? actor.principalId : null,
      createdBy: actor.principalId,
      driverId: who.driverId,
      onBehalfOf: who.onBehalfOf,
      createdAt: now,
    })
    .returning({ id: facilityTip.id });
  const tip = row && (await findTip(tx, row.id));
  if (!tip) throw new Error("createTip: the tip vanished");
  writeEvent(tx, {
    type: `${FACILITY_TIP_KIND}.created`,
    entityKind: FACILITY_TIP_KIND,
    entityId: tip.id,
    actor,
    payload: {
      facilityId: tip.facilityId,
      tripId: tip.tripId,
      source: tip.source,
      topic: tip.topic,
      answer: tip.answer,
      ...seatedPayload(who),
    },
  });
  if (tip.topic === "hazard") {
    if (!office) tellOffice(tx, tip, "hazard");
    await warnCrews(tx, tip);
  } else if (disagrees(tip)) {
    tellOffice(tx, tip, "conflicting");
  }
  return { tip, created: true };
}

// Confirms a tip or says it is out of date. Undefined when the facility has no
// such tip, or it is hidden.
export async function voteOnTip(
  tx: Tx,
  actor: SignedIn,
  at: { tipId: string; facilityId: string; tripId: string },
  said: { verdict: TipVerdict; note?: string | null | undefined },
): Promise<TipRecord | undefined> {
  await limitTeller(tx, actor);
  await lockTips(tx, at.facilityId);
  const now = new Date();
  const before = await findTip(tx, at.tipId);
  if (!before || before.facilityId !== at.facilityId || before.hiddenAt) return undefined;
  const who = await tellerOf(tx, actor, now);
  await say(tx, actor, who, before, { ...said, tripId: at.tripId }, now);
  const after = (await findTip(tx, at.tipId)) as TipRecord;
  const doubted = (t: TipRecord) => t.standing.doubts.includes("reported");
  if (doubted(after) && !doubted(before)) tellOffice(tx, after, "reported");
  else if (disagrees(after) && !disagrees(before)) tellOffice(tx, after, "conflicting");
  return after;
}

export const mayStillChange = (tip: TipRow, person: string, now = new Date()) =>
  personOf(tip) === person &&
  tip.hiddenAt === null &&
  (tip.checkedAt === null || tip.source === "office") &&
  now.getTime() - tip.createdAt.getTime() <= OWN_TIP_WINDOW_MS;

const CONTENT = ["topic", "answer", "text", "lat", "lng"] as const;

// Changes the fields named. What people said of the old words no longer
// counts for new ones. office: the change is the office's, which checks the tip
// too; otherwise the one who left it, who may only reword or withdraw it.
export async function updateTip(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: TipPatch,
  office: boolean,
  may: (tip: TipRecord) => void,
): Promise<TipRecord | undefined> {
  const [at] = await tx
    .select({ facilityId: facilityTip.facilityId })
    .from(facilityTip)
    .where(eq(facilityTip.id, id));
  if (!at) return undefined;
  await lockTips(tx, at.facilityId);
  const now = new Date();
  const before = await findTip(tx, id);
  if (!before) return undefined;
  may(before);
  const set: Partial<TipRow> = {};
  const changed = new Set<string>();
  for (const key of CONTENT) {
    if (patch[key] === undefined || patch[key] === before[key]) continue;
    Object.assign(set, { [key]: patch[key] });
    changed.add(key === "lat" || key === "lng" ? "place" : key);
  }
  if (changed.size) {
    checkContent({ ...before, ...set });
    set.basisAt = now;
  }
  if (office && (changed.size || patch.checked)) {
    Object.assign(set, { basisAt: now, checkedAt: now, checkedBy: actor.principalId });
    changed.add("checkedAt");
  }
  if (patch.hidden !== undefined && patch.hidden !== (before.hiddenAt !== null)) {
    if (patch.hidden && office && !patch.hiddenReason) throw badInput("hiddenReason", "say why it is hidden");
    Object.assign(
      set,
      patch.hidden
        ? {
            hiddenAt: now,
            hiddenBy: actor.principalId,
            hiddenReason: patch.hiddenReason ?? "Withdrawn by the one who left it",
          }
        : { hiddenAt: null, hiddenBy: null, hiddenReason: null },
    );
    changed.add("hidden");
  }
  if (!changed.size) return before;
  await tx
    .update(facilityTip)
    .set({ ...set, updatedAt: now })
    .where(eq(facilityTip.id, id));
  const after = (await findTip(tx, id)) as TipRecord;
  writeEvent(tx, {
    type: `${FACILITY_TIP_KIND}.updated`,
    entityKind: FACILITY_TIP_KIND,
    entityId: id,
    actor,
    payload: {
      facilityId: after.facilityId,
      ...changePayload(FACILITY_TIP_KIND, before, after, [...changed]),
    },
  });
  // Made a warning, or brought back as one: once per trip, as when it was left.
  const warns = (t: TipRecord) => t.topic === "hazard" && t.hiddenAt === null;
  if (warns(after) && !warns(before)) await warnCrews(tx, after);
  if (!office && !after.hiddenAt && disagrees(after) && !disagrees(before)) {
    tellOffice(tx, after, "conflicting");
  }
  return after;
}
