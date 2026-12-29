import { z } from "@hono/zod-openapi";
import {
  BONUS_CATEGORIES,
  BONUS_DECISIONS,
  BONUS_PERIODS,
  DRIVER_CLASSIFICATIONS,
  DRIVER_MEASURES,
} from "../db/schema/index.js";
import { idField } from "../fleet/http.js";
import { multiLine, singleLine } from "../http/fields.js";
import { BONUS_BASES, MEASURE_NAMES } from "./rules.js";

// What bonuses look like over HTTP (src/bonuses/routes.ts).

const places = (n: number, digits: number) => Number(n.toFixed(digits)) === n;
export const day = z
  .string()
  .date()
  .refine((d) => d >= "1950" && d < "2200", "must be from 1950 to 2199");
const dollars = z
  .number()
  .positive()
  .max(100_000)
  .refine((n) => places(n, 2), "at most two decimal places");
const rate = z
  .number()
  .positive()
  .max(100_000)
  .refine((n) => places(n, 4), "at most four decimal places");
const goal = z
  .number()
  .min(0)
  .max(1_000_000)
  .refine((n) => places(n, 2), "at most two decimal places");

const Basis = z.enum(BONUS_BASES).openapi({
  description:
    "per_mile: rate is dollars for each mile of the driver's completed trips, loaded and deadhead. " +
    "amount: rate is dollars. percent: rate is a percent of what those trips paid the driver",
});
const Measure = z.enum(MEASURE_NAMES).openapi("BonusMeasure", {
  description:
    "Worked out from trips: miles, trips, loads, on_time_percent, paperwork_percent, inspections_percent. From the " +
    "safety record: clean_inspections, preventable_accidents, violations, failed_inspections, complaints. From the " +
    "monthly driver measures: fuel_mpg, idle_percent, speeding_events, hard_braking_events, safety_score. Fewer is " +
    "better for preventable_accidents, violations, failed_inspections, complaints, idle_percent, speeding_events " +
    "and hard_braking_events: their goal is a most, every other goal is a least",
});
const Installments = z
  .array(z.object({ days: z.number().int().min(0).max(3660), amount: dollars }).strict())
  .min(1)
  .max(24);

export const RulesIn = z
  .object({
    who: z
      .object({
        classifications: z
          .array(z.enum(DRIVER_CLASSIFICATIONS))
          .min(1)
          .nullable()
          .default(["company"])
          .openapi({ description: "null: any. Default: company drivers only" }),
        driverIds: z.array(idField).min(1).max(1000).nullable().default(null).openapi({
          description: "Only these drivers; null: whoever else fits",
        }),
        fleetIds: z.array(idField).min(1).max(1000).nullable().default(null).openapi({
          description: "Only drivers in one of these fleets now; null: whichever fleet, or none",
        }),
        payPlanIds: z.array(idField).min(1).max(1000).nullable().default(null).openapi({
          description: "Only drivers paid now by one of these pay plans; null: whichever plan, or none",
        }),
        minDaysEmployed: z.number().int().min(1).max(3660).nullable().default(null),
      })
      .strict()
      .prefault({}),
    musts: z
      .array(
        z
          .object({
            measure: Measure,
            goal,
            days: z
              .number()
              .int()
              .min(1)
              .max(1096)
              .nullable()
              .default(null)
              .openapi({
                description:
                  "Counted over so many days up to the period's last day, such as none in 90 days, and never over " +
                  "less than the period. Only for what is counted from the safety record. null: over the period",
              }),
          })
          .strict(),
      )
      .max(20)
      .default([])
      .openapi({ description: "Every one has to be met for anything to be paid" }),
    base: z
      .object({ basis: Basis, rate })
      .strict()
      .nullable()
      .default(null)
      .openapi({ description: "Paid when the musts are met" }),
    extras: z
      .array(
        z
          .object({
            measure: Measure,
            basis: Basis,
            steps: z.array(z.object({ goal, rate }).strict()).min(1).max(10),
          })
          .strict(),
      )
      .max(20)
      .default([])
      .openapi({
        description: "Paid on top when the musts are met, each by itself, at the best step reached",
      }),
    maxAmount: dollars.nullable().default(null).openapi({ description: "The most it pays for one period" }),
    graceMinutes: z
      .number()
      .int()
      .min(0)
      .max(1440)
      .default(15)
      .openapi({ description: "How late still counts as on time" }),
    paperworkHours: z
      .number()
      .int()
      .min(1)
      .max(720)
      .default(24)
      .openapi({ description: "How long after leaving a delivery its paperwork is in on time" }),
    event: z
      .discriminatedUnion("on", [
        z
          .object({
            on: z.literal("clean_inspection"),
            amount: dollars,
            levels: z
              .array(z.object({ level: z.number().int().min(1).max(8), amount: dollars }).strict())
              .max(8)
              .default([])
              .openapi({ description: "Another amount for an inspection of that level" }),
          })
          .strict(),
        z
          .object({
            on: z.literal("anniversary"),
            amount: dollars,
            perYear: z
              .boolean()
              .default(false)
              .openapi({ description: "The amount for each year worked, instead of the same every year" }),
          })
          .strict(),
        z.object({ on: z.literal("hired"), installments: Installments }).strict(),
        z.object({ on: z.literal("referral"), installments: Installments }).strict(),
      ])
      .nullable()
      .default(null)
      .openapi({
        description:
          "For a program whose period is event, instead of musts, base and extras. hired: so many days after the " +
          "driver was hired. referral: so many days after a driver they referred was hired, while that driver is " +
          "still here",
      }),
  })
  .strict()
  .openapi("BonusRules");

const name = singleLine(80);
const description = multiLine(2000).nullable();
export const ProgramCreate = z
  .object({
    name,
    category: z.enum(BONUS_CATEGORIES),
    description: description.optional().openapi({ description: "For the drivers" }),
    period: z.enum(BONUS_PERIODS).openapi({
      description:
        "Calendar months, quarters or years. pay_period: each driver's own, by the pay schedule of their pay plan or " +
        "the company; without one, weeks from Sunday to Saturday. event: paid when something happens. Never changes",
    }),
    startsOn: day.openapi({ description: "For a month, quarter or year: its first day. Otherwise any day" }),
    endsOn: day
      .nullable()
      .optional()
      .openapi({ description: "The last day; for a month, quarter or year, its last day" }),
    rules: RulesIn,
  })
  .strict()
  .openapi("BonusProgramCreate");
export const ProgramPatchBody = z
  .object({
    name: name.optional(),
    category: z.enum(BONUS_CATEGORIES).optional(),
    description: description.optional(),
    endsOn: day.nullable().optional(),
    rules: RulesIn.optional().openapi({
      description:
        "All of them. They count from the next period; paid by the event, from tomorrow; by the pay period, for " +
        "those that begin from tomorrow",
    }),
  })
  .strict()
  .openapi("BonusProgramUpdate");
export const PreviewBody = z
  .object({
    period: z.enum(BONUS_PERIODS),
    rules: RulesIn,
    from: day,
    to: day.openapi({
      description: "At most 366 days after from. Whole periods that hold these days are tried",
    }),
  })
  .strict()
  .refine((v) => v.from <= v.to && Date.parse(v.to) - Date.parse(v.from) <= 366 * 86_400_000, {
    path: ["to"],
    message: "must be from `from` to 366 days after it",
  })
  .openapi("BonusPreview");

const seen = z.number().nullable().openapi({
  description: "The amount that was shown; null: it could not be worked out yet, or is no longer there",
});
export const DecideBody = z
  .object({
    decision: z.enum(BONUS_DECISIONS),
    items: z
      .array(
        z
          .object({
            programId: idField,
            driverId: idField,
            key: z.string().min(1).max(200).openapi({ description: "The bonus's key, as the list gives it" }),
            seen,
            amount: dollars.optional().openapi({
              description: "Pay this instead of what was worked out, with a reason. Not when declining",
            }),
            reason: singleLine(500).optional().openapi({
              description: "The driver reads it. Needed to decline, and to pay another amount",
            }),
          })
          .strict(),
      )
      .min(1)
      .max(200),
  })
  .strict()
  .openapi("BonusDecision");
export const KeepBody = z.object({ seen }).strict().openapi("BonusKeep");
export const ReasonBody = z.object({ reason: singleLine(500) }).strict();

// ---- what is answered ----

// RulesIn once saved: every field is there, whatever was left out.
const installments = z.array(z.object({ days: z.number().int(), amount: z.number() }));
const EventOut = z
  .discriminatedUnion("on", [
    z.object({
      on: z.literal("clean_inspection"),
      amount: z.number(),
      levels: z
        .array(z.object({ level: z.number().int(), amount: z.number() }))
        .openapi({ description: "Another amount for an inspection of that level" }),
    }),
    z.object({
      on: z.literal("anniversary"),
      amount: z.number(),
      perYear: z.boolean().openapi({
        description: "The amount for each year worked, instead of the same every year",
      }),
    }),
    z.object({ on: z.literal("hired"), installments }),
    z.object({ on: z.literal("referral"), installments }),
  ])
  .nullable();
const Rules = z
  .object({
    who: z.object({
      classifications: z
        .array(z.enum(DRIVER_CLASSIFICATIONS))
        .nullable()
        .openapi({ description: "null: any" }),
      driverIds: z.array(z.string()).nullable(),
      fleetIds: z.array(z.string()).nullable(),
      payPlanIds: z.array(z.string()).nullable(),
      minDaysEmployed: z.number().int().nullable(),
    }),
    musts: z.array(z.object({ measure: Measure, goal: z.number(), days: z.number().int().nullable() })),
    base: z.object({ basis: z.enum(BONUS_BASES), rate: z.number() }).nullable(),
    extras: z.array(
      z.object({
        measure: Measure,
        basis: z.enum(BONUS_BASES),
        steps: z.array(z.object({ goal: z.number(), rate: z.number() })),
      }),
    ),
    maxAmount: z.number().nullable(),
    graceMinutes: z.number().int(),
    paperworkHours: z.number().int(),
    event: EventOut,
  })
  .openapi("BonusProgramRules", { description: "As in BonusRules, with every field given" });
export const ProgramOut = z
  .object({
    id: z.string(),
    name: z.string(),
    category: z.enum(BONUS_CATEGORIES),
    description: z.string().nullable(),
    period: z.enum(BONUS_PERIODS),
    startsOn: z.string(),
    endsOn: z.string().nullable(),
    status: z.enum(["upcoming", "running", "ended"]),
    rules: Rules,
    next: z
      .object({ from: z.string(), rules: Rules })
      .nullable()
      .openapi({ description: "Changed rules, and the day they begin to count" }),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("BonusProgram");

const Item = z
  .object({
    day: z.string(),
    tripId: z.string().nullable(),
    tripNumber: z.string().nullable(),
    stopId: z.string().nullable(),
    place: z.string().nullable(),
    late: z
      .number()
      .nullable()
      .openapi({ description: "Minutes late; for paperwork, the hours it took, null while it isn't in" }),
    recordId: z.string().nullable().openapi({ description: "The safety record" }),
    excused: z.string().nullable().openapi({ description: "Why the office excused it" }),
  })
  .openapi("BonusItem");
const Part = z
  .object({
    basis: z.enum(BONUS_BASES),
    rate: z.number(),
    quantity: z.number().openapi({
      description:
        "Miles, or dollars of trip pay; for a set amount 1, or the part of a pay period that counts (cut)",
    }),
    amount: z.number(),
  })
  .openapi("BonusPart");
export const Result = z
  .object({
    amount: z.number().nullable().openapi({ description: "null while something it needs is missing" }),
    soFar: z.number().openapi({ description: "As things stand, leaving out what is missing" }),
    waiting: z
      .array(
        z.object({
          for: z
            .enum(["trip_open", "trip_miles", "trip_pay", "paperwork", "finding", "measure", "hire_date"])
            .openapi({
              description:
                "trip_open: delivered and not closed. trip_miles, trip_pay: the trip lacks them. paperwork: there is " +
                "still time for it. finding: a safety record nobody decided. measure: no value for that month. " +
                "hire_date: the driver has none",
            }),
          tripId: z.string().optional(),
          tripNumber: z.string().optional(),
          stopId: z.string().optional(),
          recordId: z.string().optional(),
          day: z.string().optional(),
          measure: z.enum(DRIVER_MEASURES).optional(),
          month: z.string().optional(),
        }),
      )
      .openapi({ description: "What is missing" }),
    musts: z.array(
      z.object({
        measure: z.enum(MEASURE_NAMES),
        goal: z.number(),
        days: z.number().int().nullable().openapi({
          description: "Counted over so many days up to the period's last; null: over the period",
        }),
        met: z.boolean(),
        clearOn: z
          .string()
          .nullable()
          .openapi({
            description:
              "For one missed over so many days: the first day it is met again if nothing more happens. Periods that " +
              "end from then on can be earned",
          }),
      }),
    ),
    base: Part.nullable(),
    extras: z.array(
      z.object({
        measure: z.enum(MEASURE_NAMES),
        goal: z.number().nullable().openapi({ description: "The step reached; null: none" }),
        part: Part.nullable(),
        next: z
          .object({ goal: z.number(), basis: z.enum(BONUS_BASES), rate: z.number() })
          .nullable()
          .openapi({ description: "The next better step" }),
      }),
    ),
    measured: z.array(
      z.object({
        measure: z.enum(MEASURE_NAMES),
        days: z.number().int().nullable().openapi({ description: "As the must has it" }),
        value: z.number().nullable().openapi({ description: "null: nothing to measure" }),
        good: z.number().nullable(),
        of: z.number().nullable(),
        against: z.array(Item).openapi({ description: "What counted against it, at most 100" }),
        excused: z.array(Item).openapi({ description: "What was left out" }),
      }),
    ),
    cut: z
      .object({ days: z.number().int(), of: z.number().int() })
      .nullable()
      .openapi({
        description:
          "Only so many days of a pay period count, for the program began or ended in it or the others were decided " +
          "before a change of pay schedule: set amounts and maxAmount are for that part. null: a whole period",
      }),
    capped: z.boolean(),
    noTrips: z.boolean().openapi({ description: "No trip in the period, so nothing is paid for it" }),
    notEmployed: z.boolean().openapi({
      description:
        "Decided already, but the driver didn't work here on its last day after all, or not for long enough: it " +
        "comes to 0",
    }),
    event: z.object({ on: z.string(), day: z.string(), about: z.string().nullable() }).nullable(),
  })
  .openapi("BonusResult");

const awardFields = {
  id: z.string(),
  programId: z.string(),
  driverId: z.string(),
  key: z.string(),
  from: z.string(),
  to: z.string(),
  decision: z.enum(BONUS_DECISIONS),
  computed: z.number().nullable().openapi({
    description: "What was worked out when the office last looked; null: it could not be yet",
  }),
  amount: z.number().openapi({ description: "What is paid; 0 when declined" }),
  reason: z.string().nullable(),
  adjustmentId: z.string().nullable().openapi({ description: "The pay adjustment that pays it" }),
  decidedBy: z.string(),
  decidedAt: z.string().datetime(),
  undone: z.object({ reason: z.string(), at: z.string().datetime(), by: z.string() }).nullable(),
};
const Decision = z.object(awardFields).openapi("BonusAwardDecision");
export const AwardOut = z
  .object({
    ...awardFields,
    programName: z.string(),
    driverName: z.string(),
    result: Result.openapi({ description: "How it was worked out when it was decided" }),
    settledOn: z
      .object({ id: z.string(), number: z.string().nullable() })
      .nullable()
      .openapi({ description: "The approved statement that pays it" }),
  })
  .openapi("BonusAward");

const due = {
  programId: z.string(),
  programName: z.string(),
  driverId: z.string(),
  driverName: z.string(),
  key: z.string(),
  from: z.string(),
  to: z.string(),
};
export const ReviewOut = z
  .object({
    items: z.array(
      z
        .object({
          ...due,
          status: z.enum(["to_review", "waiting", "changed"]).openapi({
            description:
              "to_review: worked out, not decided. waiting: something is missing. changed: a record changed since " +
              "it was decided",
          }),
          result: Result.nullable().openapi({ description: "null: what it was for is no longer there" }),
          award: Decision.nullable(),
        })
        .openapi("BonusToReview"),
    ),
    total: z.number().openapi({ description: "What the ones to review come to" }),
  })
  .openapi("BonusReview");
export const ResultsOut = z
  .object({
    from: z.string().openapi({
      description:
        "By the pay period: that of the program's drivers when all share one, else the company's. A driver paid by " +
        "another schedule has their own periods that touch it, each with its days",
    }),
    to: z.string(),
    over: z.boolean().openapi({ description: "The period has ended" }),
    items: z.array(z.object({ ...due, result: Result, award: Decision.nullable() })),
  })
  .openapi("BonusResults");
export const PreviewOut = z
  .object({
    total: z.number(),
    waiting: z
      .number()
      .int()
      .openapi({ description: "Bonuses left out, for something they need is missing" }),
    periods: z.array(
      z.object({
        from: z.string(),
        to: z.string(),
        total: z.number(),
        items: z.array(
          z.object({ driverId: z.string(), driverName: z.string(), key: z.string(), result: Result }),
        ),
      }),
    ),
  })
  .openapi("BonusPreviewResult");

const DriverProgram = z.object({
  id: z.string(),
  name: z.string(),
  category: z.enum(BONUS_CATEGORIES),
  description: z.string().nullable(),
  period: z.enum(BONUS_PERIODS),
});
export const DriverBonuses = z
  .object({
    current: z
      .array(
        z.object({
          program: DriverProgram,
          key: z.string(),
          from: z.string(),
          to: z.string(),
          rules: z.union([Rules, z.null()]).openapi({
            description: "Without the drivers, fleets and pay plans they name: those are the office's to see",
          }),
          result: Result,
        }),
      )
      .openapi({
        description: "The periods the driver is in, as they stand; and bonuses with a day to come",
      }),
    waiting: z
      .array(
        z.object({
          program: DriverProgram,
          key: z.string(),
          from: z.string(),
          to: z.string(),
          result: Result,
        }),
      )
      .openapi({ description: "Over, and the office has still to decide" }),
    decided: z.array(AwardOut).openapi({ description: "The latest 50 decisions, newest first" }),
  })
  .openapi("DriverBonuses");
