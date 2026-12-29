import type { Db } from "../db/client.js";
import { getTenantSetting, setTenantSetting } from "../db/schema/index.js";
import { fleetZone } from "../fleet/common.js";
import { hourIn } from "../fleet/days.js";
import { raiseFromJob } from "../notifications/raise.js";
import { today } from "./facts.js";
import { BONUS_PROGRAM_KIND } from "./programs.js";
import { type Review, review } from "./results.js";
import { periodName, plusDays } from "./rules.js";

// Once a day the office is told of bonuses that came up for review: for each
// program one notice a period, or one for each day with events.

const SCAN_KEY = "bonuses_scan";
export const BONUS_REVIEW_READY = "bonus.review_ready";
// Older ones were told of when they were new.
const NEWS_DAYS = 35;

export async function scanBonuses(db: Db, now = new Date(), fromHour = 6): Promise<number> {
  const zone = await fleetZone(db);
  const day = today(zone, now);
  if (hourIn(now, zone) < fromHour) return 0;
  if ((await getTenantSetting<string>(db, SCAN_KEY)) === day) return 0;
  const groups = new Map<string, Review[]>();
  for (const r of await review(db, now)) {
    if (r.status === "changed" || r.to < plusDays(day, -NEWS_DAYS)) continue;
    // Pay periods of two schedules may begin on the same day.
    const id = `${r.program.id}:${r.from}${r.program.period === "pay_period" ? `:${r.to}` : ""}`;
    groups.set(id, [...(groups.get(id) ?? []), r]);
  }
  for (const [id, items] of groups) {
    const first = items[0] as Review;
    await raiseFromJob(db, {
      type: BONUS_REVIEW_READY,
      entity: { kind: BONUS_PROGRAM_KIND, id: first.program.id },
      data: {
        name: first.program.name,
        period: periodName(first.program.period, first),
        from: first.from,
        drivers: new Set(items.map((r) => r.driver.id)).size,
        total: Math.round(items.reduce((n, r) => n + (r.result?.amount ?? 0), 0) * 100) / 100,
      },
      target: { kind: "holders" },
      key: `${BONUS_REVIEW_READY}:${id}`,
    });
  }
  await setTenantSetting(db, SCAN_KEY, day);
  return groups.size;
}
