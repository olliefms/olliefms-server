import { inArray } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { driver, PAY_RATE_FIELDS } from "../db/schema/index.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { type TermsView as MinimumView, termsFor as minimumFor } from "../minimumPay/terms.js";
import { type PayRates, payRatesOf } from "../pay/rates.js";
import { type Effective, termsFor } from "../perDiem/terms.js";
import { tenantPaySchedule } from "../settlements/compute.js";
import type { PaySchedule } from "../settlements/schedule.js";
import { type PayBase, payBases } from "./resolve.js";

// How a driver is paid as things stand, all of it in one place, each part with
// where it comes from: what GET /v1/drivers/{id}/pay answers, and what a
// preview and the move from terminals compare.

type Source = typeof DRIVER_KIND | "plan" | "terminal";
export type DriverPay = {
  driverId: string;
  name: string;
  archived: boolean;
  payPlan: { id: string; name: string; chosenBy: NonNullable<PayBase["chosenBy"]> } | null;
  payRates: PayRates;
  rateSources: { [K in keyof PayRates]: Source | null };
  paySchedule: { frequency: string; anchor: string | null; payDayOffsetDays: number } | null;
  // Null: not paid per diem.
  perDiem: Effective | null;
  minimumPay: MinimumView["effective"];
};
export const PAY_PARTS = ["payRates", "paySchedule", "perDiem", "minimumPay"] as const;
export type PayPart = (typeof PAY_PARTS)[number];

const scheduleView = (s: PaySchedule | null) =>
  s && { frequency: s.frequency, anchor: s.anchor ?? null, payDayOffsetDays: s.payDayOffsetDays };

export async function payOfDrivers(db: Pick<Tx, "select">, ids: string[]): Promise<Map<string, DriverPay>> {
  const out = new Map<string, DriverPay>();
  if (!ids.length) return out;
  const crew = await db.select().from(driver).where(inArray(driver.id, ids)).orderBy(driver.id);
  const bases = await payBases(db, ids);
  const perDiem = await termsFor(db, ids);
  const minimum = await minimumFor(db, ids);
  const company = await tenantPaySchedule(db);
  for (const d of crew) {
    const base = bases.get(d.id);
    const own = payRatesOf(d);
    const under = base?.rates ? payRatesOf(base.rates) : null;
    const from = base?.plan ? "plan" : "terminal";
    const pick = <T>(of: (own: unknown, under: unknown) => T) =>
      Object.fromEntries(PAY_RATE_FIELDS.map((f) => [f, of(own[f], under?.[f] ?? null)]));
    const daily = perDiem.get(d.id);
    out.set(d.id, {
      driverId: d.id,
      name: d.name,
      archived: d.archivedAt !== null,
      payPlan: base?.plan
        ? { id: base.plan.id, name: base.plan.name, chosenBy: base.chosenBy ?? "company" }
        : null,
      payRates: pick((a, b) => a ?? b) as PayRates,
      rateSources: pick((a, b) =>
        a !== null ? DRIVER_KIND : b !== null ? from : null,
      ) as DriverPay["rateSources"],
      paySchedule: scheduleView(base?.schedule ?? company),
      perDiem: daily?.paid ? daily.terms : null,
      minimumPay: minimum.get(d.id)?.effective ?? null,
    });
  }
  return out;
}

// The parts of a driver's pay that differ, whatever they come from.
export function differences(a: DriverPay | undefined, b: DriverPay | undefined): PayPart[] {
  const plain = (p: DriverPay | undefined, part: PayPart) => {
    const value = p?.[part] ?? null;
    if (part !== "minimumPay" || value === null) return JSON.stringify(value);
    return JSON.stringify({ ...value, from: undefined });
  };
  return PAY_PARTS.filter((part) => plain(a, part) !== plain(b, part));
}
