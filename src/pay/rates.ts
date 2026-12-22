import { z } from "@hono/zod-openapi";
import { PAY_METHODS, PAY_RATE_FIELDS, type PayMethod, type PayRateField } from "../db/schema/index.js";

// Driver pay rates as the API carries them: a terminal's defaults and a
// driver's overrides have the same shape. Money is a JSON number with at most
// four decimal places, stored exactly (numeric(8, 4)). null: not set.

export type PayRates = { [K in PayRateField]: K extends "payMethod" ? PayMethod | null : number | null };
const MINUTE_FIELDS = ["freeDwellMinutes", "lateGraceMinutes"] as const;
type MinuteField = (typeof MINUTE_FIELDS)[number];
const isMinutes = (f: PayRateField): f is MinuteField => (MINUTE_FIELDS as readonly string[]).includes(f);
type PayRateColumnsRow = {
  [K in PayRateField]: K extends "payMethod"
    ? PayMethod | null
    : K extends MinuteField
      ? number | null
      : string | null;
};
export type PayRatesPatch = { [K in PayRateField]?: PayRates[K] | undefined };

const MAX_MONEY = 9999.9999;
const fourPlaces = (n: number) => Math.abs(Math.round(n * 10_000) - n * 10_000) < 1e-6;

const money = (description: string) =>
  z
    .number()
    .min(0)
    .max(MAX_MONEY)
    .refine(fourPlaces, "at most four decimal places")
    .nullable()
    .openapi({ description, example: 0.55 });

const percent = (description: string) =>
  z
    .number()
    .min(0)
    .max(100)
    .refine(fourPlaces, "at most four decimal places")
    .nullable()
    .openapi({ description, example: 75 });

const minutes = (max: number, description: string, example: number) =>
  z.number().int().min(0).max(max).nullable().openapi({ description, example });

const shape = {
  payMethod: z.enum(PAY_METHODS).nullable().openapi({
    description:
      "How the driver is paid on a trip: per_mile (also when not set), percent of the trip's share of its loads' revenue, hourly, or flat per trip",
    example: "per_mile",
  }),
  loadedRatePerMile: money("Pay per loaded mile"),
  deadheadRatePerMile: money("Pay per empty (deadhead) mile"),
  extraStopFee: money("Pay per service stop beyond the first two of a trip"),
  detentionRatePerHour: money("Pay per hour at a stop beyond the free dwell time"),
  freeDwellMinutes: minutes(10_080, "Minutes at a stop before detention pay starts", 120),
  lateGraceMinutes: minutes(
    1_440,
    "Minutes after the appointment (its window's end) a truck may arrive and still earn detention at the stop",
    15,
  ),
  tonuPay: money("Flat pay for a trip cancelled as a TONU (truck ordered, not used)"),
  revenuePercent: percent(
    "Percent pay: the percentage of the trip's share of its loads' linehaul, stop-off and TONU revenue",
  ),
  fuelSurchargePercent: percent(
    "Percent pay: the percentage of the trip's share of its loads' fuel surcharge",
  ),
  accessorialPercent: percent(
    "Percent pay: the percentage of the trip's share of its loads' detention, layover, accessorial and other revenue (never lumper)",
  ),
  hourlyRate: money("Hourly pay: pay per hour on the trip"),
  flatPerTrip: money("Flat pay: the amount for each trip"),
};

export const PayRatesSchema = z.object(shape).openapi("PayRates");

// A patch of the rates: only the fields given change; null clears one.
export const PayRatesPatchSchema = z.object(shape).partial().strict().openapi("PayRatesPatch");

const number = (value: string | null) => (value === null ? null : Number(value));

export function payRatesOf(row: PayRateColumnsRow): PayRates {
  return {
    payMethod: row.payMethod,
    loadedRatePerMile: number(row.loadedRatePerMile),
    deadheadRatePerMile: number(row.deadheadRatePerMile),
    extraStopFee: number(row.extraStopFee),
    detentionRatePerHour: number(row.detentionRatePerHour),
    freeDwellMinutes: row.freeDwellMinutes,
    lateGraceMinutes: row.lateGraceMinutes,
    tonuPay: number(row.tonuPay),
    revenuePercent: number(row.revenuePercent),
    fuelSurchargePercent: number(row.fuelSurchargePercent),
    accessorialPercent: number(row.accessorialPercent),
    hourlyRate: number(row.hourlyRate),
    flatPerTrip: number(row.flatPerTrip),
  };
}

export const NO_PAY_RATES = Object.fromEntries(PAY_RATE_FIELDS.map((f) => [f, null])) as {
  [K in PayRateField]: null;
};

// The columns a patch writes, with the names of those that change.
export function payRateChanges(
  before: PayRateColumnsRow | null,
  patch: PayRatesPatch | undefined,
): { set: Partial<PayRateColumnsRow>; changed: PayRateField[] } {
  const set: Record<string, string | number | null> = {};
  const changed: PayRateField[] = [];
  if (!patch) return { set, changed };
  for (const field of PAY_RATE_FIELDS) {
    const value = patch[field];
    if (value === undefined) continue;
    const column =
      value === null || field === "payMethod" || isMinutes(field) ? value : (value as number).toFixed(4);
    const was = before ? before[field] : null;
    const same =
      field === "payMethod" || isMinutes(field)
        ? was === column
        : number(was as string | null) === number(column as string | null);
    if (before && same) continue;
    set[field] = column;
    changed.push(field);
  }
  return { set: set as Partial<PayRateColumnsRow>, changed };
}
