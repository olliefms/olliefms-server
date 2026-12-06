import { integer, numeric } from "drizzle-orm/pg-core";

// The driver pay rates a terminal sets as its defaults and a driver can
// override, field by field. A trip (R22) resolves each one as the trip's own,
// else the driver's, else the driver's terminal's. Money is exact: numeric
// with four places, so a rate such as 0.5250 a mile is kept as given.
export const payRateColumns = () => ({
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
});

export const PAY_RATE_FIELDS = [
  "loadedRatePerMile",
  "deadheadRatePerMile",
  "extraStopFee",
  "detentionRatePerHour",
  "freeDwellMinutes",
  "lateGraceMinutes",
  "tonuPay",
] as const;
export type PayRateField = (typeof PAY_RATE_FIELDS)[number];
