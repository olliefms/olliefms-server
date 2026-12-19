import { type SQL, sql } from "drizzle-orm";
import { type AnyPgColumn, check, integer, numeric, text } from "drizzle-orm/pg-core";

// How a driver is paid on a trip (settlements, ST2): by the mile (the
// default when not set), a percent of the trip's share of its loads'
// revenue, by the hour, or a flat amount per trip. Resolved like every rate:
// the trip's, else the driver's, else the terminal's.
export const PAY_METHODS = ["per_mile", "percent", "hourly", "flat"] as const;
export type PayMethod = (typeof PAY_METHODS)[number];

// The driver pay rates a terminal sets as its defaults and a driver can
// override, field by field. A trip (R22) resolves each one as the trip's own,
// else the driver's, else the driver's terminal's. Money is exact: numeric
// with four places, so a rate such as 0.5250 a mile is kept as given.
export const payRateColumns = () => ({
  payMethod: text("pay_method", { enum: PAY_METHODS }),
  loadedRatePerMile: numeric("loaded_rate_per_mile", { precision: 8, scale: 4 }),
  deadheadRatePerMile: numeric("deadhead_rate_per_mile", { precision: 8, scale: 4 }),
  extraStopFee: numeric("extra_stop_fee", { precision: 8, scale: 4 }),
  detentionRatePerHour: numeric("detention_rate_per_hour", { precision: 8, scale: 4 }),
  freeDwellMinutes: integer("free_dwell_minutes"),
  // Minutes after its appointment a truck may arrive and still earn
  // detention at that stop (R22); later, the stop pays none.
  lateGraceMinutes: integer("late_grace_minutes"),
  // A flat amount for a trip cancelled as a TONU (R22).
  tonuPay: numeric("tonu_pay", { precision: 8, scale: 4 }),
  // Percent pay (ST3), each a percentage (0 to 100) of the trip's share of
  // its loads' revenue lines of those types.
  revenuePercent: numeric("revenue_percent", { precision: 8, scale: 4 }),
  fuelSurchargePercent: numeric("fuel_surcharge_percent", { precision: 8, scale: 4 }),
  accessorialPercent: numeric("accessorial_percent", { precision: 8, scale: 4 }),
  // Hourly pay (ST4) and flat pay per trip.
  hourlyRate: numeric("hourly_rate", { precision: 8, scale: 4 }),
  flatPerTrip: numeric("flat_per_trip", { precision: 8, scale: 4 }),
});

export const PAY_RATE_FIELDS = [
  "payMethod",
  "loadedRatePerMile",
  "deadheadRatePerMile",
  "extraStopFee",
  "detentionRatePerHour",
  "freeDwellMinutes",
  "lateGraceMinutes",
  "tonuPay",
  "revenuePercent",
  "fuelSurchargePercent",
  "accessorialPercent",
  "hourlyRate",
  "flatPerTrip",
] as const;
export type PayRateField = (typeof PAY_RATE_FIELDS)[number];

// The checks every table with pay rate columns carries: a known method and
// percentages no greater than 100.
export const payRateChecks = (
  name: string,
  t: {
    payMethod: AnyPgColumn;
    revenuePercent: AnyPgColumn;
    fuelSurchargePercent: AnyPgColumn;
    accessorialPercent: AnyPgColumn;
  },
) => {
  const methods: SQL = sql.raw(PAY_METHODS.map((v) => `'${v}'`).join(", "));
  return [
    check(`${name}_pay_method_known`, sql`${t.payMethod} in (${methods})`),
    check(
      `${name}_pay_percent_range`,
      sql`${t.revenuePercent} <= 100 and ${t.fuelSurchargePercent} <= 100 and ${t.accessorialPercent} <= 100`,
    ),
  ];
};
