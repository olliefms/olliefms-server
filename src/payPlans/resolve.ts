import { eq, inArray } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { driver, fleet, PAY_RATE_FIELDS, payPlan, terminal } from "../db/schema/index.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import type { PayRateColumns } from "../pay/rates.js";
import { isPayFrequency, type PaySchedule } from "../settlements/schedule.js";

// Which plan pays a driver: their own, else their fleet's, else the company's.
// The only place that decides it. A company with no plans yet pays by its
// drivers' terminals (src/payPlans/move.ts moves it over).

type Read = Pick<Tx, "select">;
export type PayPlanRow = typeof payPlan.$inferSelect;

export type PayBase = {
  // Null: by the driver's terminal, no plans being in use.
  plan: PayPlanRow | null;
  // Whose choice the plan is.
  chosenBy: typeof DRIVER_KIND | "fleet" | "company" | null;
  // Under the driver's own rates. Null: no plan and no terminal.
  rates: PayRateColumns | null;
  // Null: the company's.
  schedule: PaySchedule | null;
};

export const ratesIn = (row: PayRateColumns): PayRateColumns =>
  Object.fromEntries(PAY_RATE_FIELDS.map((f) => [f, row[f]])) as PayRateColumns;

export const scheduleIn = (row: {
  payFrequency: string | null;
  payPeriodAnchor: string | null;
  payDayOffsetDays: number | null;
}): PaySchedule | null =>
  row.payFrequency && isPayFrequency(row.payFrequency)
    ? {
        frequency: row.payFrequency,
        anchor: row.payPeriodAnchor,
        payDayOffsetDays: row.payDayOffsetDays ?? 0,
      }
    : null;

export async function companyPlan(db: Read): Promise<PayPlanRow | undefined> {
  return (await db.select().from(payPlan).where(eq(payPlan.isDefault, true)))[0];
}

export async function payBases(db: Read, driverIds: string[]): Promise<Map<string, PayBase>> {
  const out = new Map<string, PayBase>();
  if (!driverIds.length) return out;
  const crew = await db
    .select({ id: driver.id, terminalId: driver.terminalId, own: driver.payPlanId, fleets: fleet.payPlanId })
    .from(driver)
    .leftJoin(fleet, eq(fleet.id, driver.fleetId))
    .where(inArray(driver.id, driverIds));
  const plans = await db.select().from(payPlan);
  const company = plans.find((p) => p.isDefault);
  if (company) {
    for (const d of crew) {
      const plan = plans.find((p) => p.id === (d.own ?? d.fleets)) ?? company;
      out.set(d.id, {
        plan,
        chosenBy: d.own ? DRIVER_KIND : d.fleets ? "fleet" : "company",
        rates: ratesIn(plan),
        schedule: scheduleIn(plan),
      });
    }
    return out;
  }
  const at = [...new Set(crew.flatMap((d) => (d.terminalId ? [d.terminalId] : [])))];
  const terminals = at.length ? await db.select().from(terminal).where(inArray(terminal.id, at)) : [];
  for (const d of crew) {
    const home = terminals.find((t) => t.id === d.terminalId);
    out.set(d.id, {
      plan: null,
      chosenBy: null,
      rates: home ? ratesIn(home) : null,
      schedule: home ? scheduleIn(home) : null,
    });
  }
  return out;
}
