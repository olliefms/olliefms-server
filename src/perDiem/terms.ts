import { eq, inArray, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { driver, facility, type PerDiemMethod, perDiemTerms, terminal } from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { fleetToday, lockFleet } from "../fleet/common.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { Problem } from "../http/problems.js";
import type { Place } from "./days.js";
import { queuePerDiemCount } from "./queue.js";

// What per diem pays: the company's terms, a terminal's and a driver's own,
// each field from the nearest that sets it (docs/design/per-diem.md).

export const PER_DIEM_TERMS_KIND = "per_diem_terms";
// How far back per diem may start: as far as days are counted.
export const MAX_DAYS_BACK = 35;

type Read = Pick<Tx, "select">;
export type Level = { kind: "company" } | { kind: "terminal"; id: string } | { kind: "crew"; id: string };

export type TermsFields = {
  method: PerDiemMethod | null;
  dailyAmount: number | null;
  amountPerMile: number | null;
  leavingShare: number | null;
  returningShare: number | null;
  startsOn: string | null;
  homeMiles: number | null;
  homeFacilityId: string | null;
};
export type Effective = {
  method: PerDiemMethod;
  dailyAmount: number | null;
  amountPerMile: number | null;
  leavingShare: number;
  returningShare: number;
  startsOn: string | null;
  homeMiles: number;
};
const NONE: TermsFields = {
  method: null,
  dailyAmount: null,
  amountPerMile: null,
  leavingShare: null,
  returningShare: null,
  startsOn: null,
  homeMiles: null,
  homeFacilityId: null,
};
const DEFAULTS = { method: "none", leavingShare: 75, returningShare: 75, homeMiles: 25 } as const;

const fieldsOf = (r: typeof perDiemTerms.$inferSelect | undefined): TermsFields =>
  r
    ? {
        method: r.method,
        dailyAmount: r.dailyAmount === null ? null : Number(r.dailyAmount),
        amountPerMile: r.amountPerMile === null ? null : Number(r.amountPerMile),
        leavingShare: r.leavingShare,
        returningShare: r.returningShare,
        startsOn: r.startsOn,
        homeMiles: r.homeMiles,
        homeFacilityId: r.homeFacilityId,
      }
    : NONE;

// The nearest first.
export function resolve(levels: TermsFields[]): Effective {
  const first = <K extends keyof TermsFields>(key: K) =>
    levels.map((l) => l[key]).find((v) => v !== null) ?? null;
  return {
    method: first("method") ?? DEFAULTS.method,
    dailyAmount: first("dailyAmount"),
    amountPerMile: first("amountPerMile"),
    leavingShare: first("leavingShare") ?? DEFAULTS.leavingShare,
    returningShare: first("returningShare") ?? DEFAULTS.returningShare,
    startsOn: first("startsOn"),
    homeMiles: first("homeMiles") ?? DEFAULTS.homeMiles,
  };
}

const whereOf = (l: Level) =>
  l.kind === "company"
    ? sql`${perDiemTerms.terminalId} is null and ${perDiemTerms.driverId} is null`
    : l.kind === "terminal"
      ? eq(perDiemTerms.terminalId, l.id)
      : eq(perDiemTerms.driverId, l.id);

async function ownTerms(db: Read, l: Level): Promise<TermsFields> {
  const [row] = await db.select().from(perDiemTerms).where(whereOf(l));
  return fieldsOf(row);
}

// Whether anyone here is paid per diem.
export async function perDiemOn(db: Read): Promise<boolean> {
  const [row] = await db
    .select({ id: perDiemTerms.id })
    .from(perDiemTerms)
    .where(sql`${perDiemTerms.method} <> 'none'`)
    .limit(1);
  return row !== undefined;
}

export type CrewTerms = { terms: Effective; homes: Place[]; classification: string };

// What applies to each of these drivers, and the places that are home to them:
// their terminal's (the default terminal's when they have none) and their own.
export async function termsFor(db: Read, driverIds: string[]): Promise<Map<string, CrewTerms>> {
  const out = new Map<string, CrewTerms>();
  if (!driverIds.length) return out;
  const rows = await db.select().from(perDiemTerms);
  const crew = await db
    .select({ id: driver.id, terminalId: driver.terminalId, classification: driver.classification })
    .from(driver)
    .where(inArray(driver.id, driverIds));
  const terminals = await db
    .select({ id: terminal.id, isDefault: terminal.isDefault, lat: facility.lat, lng: facility.lng })
    .from(terminal)
    .leftJoin(facility, eq(facility.id, terminal.facilityId));
  const ownHomes = rows.flatMap((r) => (r.homeFacilityId ? [r.homeFacilityId] : []));
  const places = ownHomes.length
    ? await db
        .select({ id: facility.id, lat: facility.lat, lng: facility.lng })
        .from(facility)
        .where(inArray(facility.id, ownHomes))
    : [];
  const company = fieldsOf(rows.find((r) => r.terminalId === null && r.driverId === null));
  for (const d of crew) {
    const at = terminals.find((t) => (d.terminalId ? t.id === d.terminalId : t.isDefault));
    const own = fieldsOf(rows.find((r) => r.driverId === d.id));
    const theirs = fieldsOf(at ? rows.find((r) => r.terminalId === at.id) : undefined);
    const homes = [at, places.find((p) => p.id === own.homeFacilityId)].flatMap((p) =>
      p && p.lat !== null && p.lng !== null ? [{ lat: p.lat, lng: p.lng }] : [],
    );
    out.set(d.id, { terms: resolve([own, theirs, company]), homes, classification: d.classification });
  }
  return out;
}

const badInput = (detail: string, path: string) =>
  new Problem(400, "validation", "Bad Request", detail, { errors: [{ path, message: detail }] });

// The levels above this one, nearest first.
async function above(db: Read, l: Level): Promise<TermsFields[]> {
  if (l.kind === "company") return [];
  const company = await ownTerms(db, { kind: "company" });
  if (l.kind === "terminal") return [company];
  const [d] = await db.select({ terminalId: driver.terminalId }).from(driver).where(eq(driver.id, l.id));
  const [at] = await db
    .select({ id: terminal.id })
    .from(terminal)
    .where(d?.terminalId ? eq(terminal.id, d.terminalId) : eq(terminal.isDefault, true));
  return at ? [await ownTerms(db, { kind: "terminal", id: at.id }), company] : [company];
}

export type TermsView = { own: TermsFields; effective: Effective };

async function exists(db: Read, l: Level): Promise<boolean> {
  if (l.kind === "company") return true;
  const table = l.kind === "terminal" ? terminal : driver;
  return (await db.select({ id: table.id }).from(table).where(eq(table.id, l.id))).length > 0;
}

export async function readTerms(db: Read, l: Level): Promise<TermsView | undefined> {
  if (!(await exists(db, l))) return undefined;
  const own = await ownTerms(db, l);
  return { own, effective: resolve([own, ...(await above(db, l))]) };
}

// Terminals and drivers with a method of their own take the rest from above:
// a change there may not leave one with no amount, and one left with no first
// day keeps the one it had.
async function settleBelow(tx: Tx, l: Level, startsOn: string) {
  if (l.kind === "crew") return;
  const rows = await tx
    .select({ row: perDiemTerms, name: driver.name, at: terminal.name })
    .from(perDiemTerms)
    .leftJoin(driver, eq(driver.id, perDiemTerms.driverId))
    .leftJoin(terminal, eq(terminal.id, perDiemTerms.terminalId))
    .where(sql`${perDiemTerms.terminalId} is not null or ${perDiemTerms.driverId} is not null`);
  for (const { row, name, at } of rows) {
    const level: Level = row.driverId
      ? { kind: "crew", id: row.driverId }
      : { kind: "terminal", id: row.terminalId as string };
    const on = (await readTerms(tx, level))?.effective;
    if (!on || on.method === "none") continue;
    const [amount, path] =
      on.method === "per_day"
        ? ([on.dailyAmount, "dailyAmount"] as const)
        : ([on.amountPerMile, "amountPerMile"] as const);
    if (amount === null)
      throw badInput(
        `${name ?? at} is paid ${on.method} by terms of their own and takes the amount from here`,
        path,
      );
    if (on.startsOn === null)
      await tx.update(perDiemTerms).set({ startsOn }).where(eq(perDiemTerms.id, row.id));
  }
}

export type TermsInput = { [K in keyof TermsFields]?: TermsFields[K] | undefined };

// Replaces the terms of one level: what is left out goes back to the level above.
export async function putTerms(
  tx: Tx,
  actor: SignedIn,
  l: Level,
  input: TermsInput,
  now = new Date(),
): Promise<TermsView | undefined> {
  // One writer at a time, and none while a statement is approved by the terms.
  await lockFleet(tx);
  const was = await readTerms(tx, l);
  if (!was) return undefined;
  const next: TermsFields = { ...NONE };
  for (const key of Object.keys(NONE) as Array<keyof TermsFields>)
    (next as Record<string, unknown>)[key] = input[key] ?? null;
  const today = await fleetToday(tx, now);
  const higher = await above(tx, l);
  if (next.startsOn !== null && (next.startsOn !== was.own.startsOn || was.effective.method === "none")) {
    const first = new Date(Date.parse(`${today}T00:00:00Z`) - MAX_DAYS_BACK * 86_400_000);
    if (next.startsOn < first.toISOString().slice(0, 10))
      throw badInput(`startsOn may be at most ${MAX_DAYS_BACK} days back`, "startsOn");
  }
  const on = resolve([next, ...higher]);
  // Switched on without a day: from today, never from whenever the level above
  // began. Already on: as it was, so days waiting for a statement stay payable.
  if (on.method !== "none" && next.startsOn === null) {
    if (was.effective.method === "none") next.startsOn = today;
    else next.startsOn = was.own.startsOn ?? (on.startsOn === null ? today : null);
  }
  if (on.method === "per_day" && on.dailyAmount === null)
    throw badInput("Per day needs a dailyAmount", "dailyAmount");
  if (on.method === "per_mile" && on.amountPerMile === null)
    throw badInput("Per mile needs an amountPerMile", "amountPerMile");
  if (next.homeFacilityId !== null && next.homeFacilityId !== was.own.homeFacilityId) {
    const [f] = await tx
      .select({ lat: facility.lat })
      .from(facility)
      .where(eq(facility.id, next.homeFacilityId))
      .for("share");
    if (!f) throw badInput("No such facility", "homeFacilityId");
  }
  const changed = (Object.keys(NONE) as Array<keyof TermsFields>).filter((k) => next[k] !== was.own[k]);
  if (!changed.length) return was;
  await tx.delete(perDiemTerms).where(whereOf(l));
  if (Object.values(next).some((v) => v !== null)) {
    await tx.insert(perDiemTerms).values({
      ...next,
      dailyAmount: next.dailyAmount === null ? null : next.dailyAmount.toFixed(2),
      amountPerMile: next.amountPerMile === null ? null : next.amountPerMile.toFixed(4),
      terminalId: l.kind === "terminal" ? l.id : null,
      driverId: l.kind === "crew" ? l.id : null,
      updatedBy: actor.principalId,
    });
  }
  await settleBelow(tx, l, was.effective.startsOn ?? today);
  writeEvent(tx, {
    type: `${PER_DIEM_TERMS_KIND}.updated`,
    entityKind: PER_DIEM_TERMS_KIND,
    entityId: l.kind === "company" ? "company" : l.id,
    actor,
    payload: {
      ...changePayload(PER_DIEM_TERMS_KIND, was.own, next, changed),
      level: l.kind === "crew" ? DRIVER_KIND : l.kind,
    },
  });
  await queuePerDiemCount(tx, { full: true });
  return { own: next, effective: resolve([next, ...higher]) };
}
