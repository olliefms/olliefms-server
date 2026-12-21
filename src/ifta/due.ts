import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { getTenantSetting, setTenantSetting, truck } from "../db/schema/index.js";
import { fleetZone } from "../fleet/common.js";
import { raiseFromJob } from "../notifications/raise.js";
import { localDay } from "./distance.js";
import { filings } from "./returns.js";
import { findProfile, type Quarter, quarterDue, quarterName, quarterOf } from "./store.js";

// The ifta.due notice (decision IF15): while a quarter's return is unfiled,
// once DUE_NOTICE_DAYS before its due date (the last day of the month after
// the quarter, moved past a weekend) and once the day after it passes. Only
// for a fleet that files its own return (a profile and a truck it covers
// itself: owner-operators whose carrier files get no notice). Rides the
// hourly compliance scan, at most once a local day per tenant, from
// fromHour local time; each stage is raised once (SENT_KEY), not every day.

export const DUE_NOTICE_DAYS = 15;
const SCAN_KEY = "ifta.due.scan";
const SENT_KEY = "ifta.due.sent";
const DAY_MS = 86_400_000;

const previous = (q: Quarter): Quarter =>
  q.quarter === 1
    ? { year: q.year - 1, quarter: 4 }
    : { year: q.year, quarter: (q.quarter - 1) as 1 | 2 | 3 };
// IFTA moves a due date on a Saturday or Sunday to the Monday. Holidays
// differ by jurisdiction and are not modelled: the notice says the date.
export function dueDay(q: Quarter): string {
  const d = new Date(`${quarterDue(q)}T00:00:00Z`);
  const wd = d.getUTCDay();
  if (wd === 6) d.setUTCDate(d.getUTCDate() + 2);
  if (wd === 0) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);

export async function scanIftaDue(db: Db, now = new Date(), fromHour = 6): Promise<number> {
  const profile = await findProfile(db);
  if (!profile) return 0;
  const [own] = await db.select({ id: truck.id }).from(truck).where(eq(truck.iftaCoverage, "own")).limit(1);
  if (!own) return 0;
  const zone = await fleetZone(db);
  const today = localDay(now, zone);
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "2-digit", hourCycle: "h23" }).format(now),
  );
  if (hour < fromHour) return 0;
  if ((await getTenantSetting<string>(db, SCAN_KEY)) === today) return 0;
  // The quarter before this one is the one coming due (or just past due);
  // the one before that, if still unfiled, was noticed already.
  const q = previous(quarterOf(today));
  const quarter = quarterName(q);
  const dueOn = dueDay(q);
  const left = daysBetween(today, dueOn);
  let raised = 0;
  const stage = left < 0 ? "overdue" : left <= DUE_NOTICE_DAYS ? "soon" : null;
  const sent = `${quarter}:${stage}`;
  if (
    stage &&
    (await getTenantSetting<string>(db, SENT_KEY)) !== sent &&
    !(await filings(db, quarter)).length
  ) {
    await raiseFromJob(db, {
      type: "ifta.due",
      entity: { kind: "ifta_return", id: quarter },
      data: { quarter, dueOn, daysLeft: left, stage },
      target: { kind: "holders" },
      key: `ifta.due:${quarter}:${stage}`,
    });
    await setTenantSetting(db, SENT_KEY, sent);
    raised++;
  }
  await setTenantSetting(db, SCAN_KEY, today);
  return raised;
}
