import { z } from "@hono/zod-openapi";
import { HOS_DUTY_STATUSES, HOS_SOURCES } from "../db/schema/index.js";
import type { HoursInput } from "./store.js";

// The hours a driver has left as the API takes and shows them: entered on
// their own, given with a plan, or told in a check call.

export const instant = z.string().datetime({ offset: true });
export const minutes = (max: number) => z.number().int().min(0).max(max);

// The first part of a split sleeper berth (49 CFR 395.1(g)(1)(ii)).
const Split = z
  .object({
    endedAt: instant.openapi({ description: "At most 48 hours before asOf" }),
    minutes: z.number().int().min(120).max(2880).openapi({ description: "How long it was" }),
    sleeper: z.boolean().optional().openapi({
      description: "At least 7 hours of it in a row were in the sleeper berth; false when left out",
    }),
    drivenMinutes: minutes(660).nullable().optional().openapi({
      description: "Driving since it ended; taken at its most when left out",
    }),
    countedInWindow: z
      .boolean()
      .optional()
      .openapi({
        description:
          "true when windowMinutes still runs through this rest, as a log shows it until the second part is " +
          "taken: a plan then gives it back, unless windowMinutes is 0 (how long ago it ran out is not known). false, or left out: windowMinutes already leaves it out",
      }),
  })
  .strict()
  .openapi("HosSplitGiven");

export const hoursFields = {
  asOf: instant.optional().openapi({
    description: "When these were the hours left; now when left out. Within the last 30 days",
  }),
  status: z.enum(HOS_DUTY_STATUSES).openapi({ description: "The duty status at asOf" }),
  driveMinutes: minutes(660).openapi({ description: "Driving time left of the 11 hours" }),
  windowMinutes: minutes(840).openapi({ description: "Time left in the 14-hour window" }),
  cycleMinutes: minutes(4200).openapi({
    description: "On-duty time left of the 70 hours in 8 days, or 60 in 7",
  }),
  breakMinutes: minutes(480).nullable().optional().openapi({
    description: "Driving time left before a 30-minute break is due; worked out at its least when left out",
  }),
  restingSince: instant
    .nullable()
    .optional()
    .openapi({
      description:
        "When the rest under way began, with status off_duty or sleeper; asOf when left out. With sleeper, all of it " +
        "is taken to be in the berth",
    }),
  recapMinutes: z
    .array(minutes(1440))
    .max(8)
    .optional()
    .openapi({
      description:
        "On-duty minutes that come back at each coming midnight (home terminal time), the next one first; together " +
        "at most the cycle minutes used so far. " +
        "Left out of hours entered, those of the entry before are kept, less the midnights since, unless a 34-hour " +
        "restart may have come between or the two do not agree; [] says none. Left out of hours given to a plan, none come back",
    }),
  split: Split.nullable()
    .optional()
    .openapi({
      description:
        "For a driver splitting their rest: the last rest of 2 hours or more before the one under way. The " +
        "rest under way is told by status and restingSince. Left out of hours entered, the one of the entry before is " +
        "kept while the time and driving since leave no room for another rest of 2 hours; null says there is none",
    }),
};
export const Hours = z
  .object({
    id: z.string(),
    driverId: z.string(),
    asOf: z.string().datetime(),
    status: z.enum(HOS_DUTY_STATUSES),
    driveMinutes: z.number().int(),
    windowMinutes: z.number().int(),
    cycleMinutes: z.number().int(),
    breakMinutes: z.number().int().nullable(),
    restingSince: z.string().datetime().nullable(),
    recapMinutes: z.array(z.number().int()),
    split: z
      .object({
        endedAt: z.string().datetime(),
        minutes: z.number().int(),
        sleeper: z.boolean(),
        drivenMinutes: z.number().int().nullable(),
        countedInWindow: z.boolean(),
      })
      .nullable()
      .openapi({ description: "The first part of a split rest, as entered" }),
    source: z.enum(HOS_SOURCES).openapi({ description: "Who entered it" }),
    notes: z.string().nullable(),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
  })
  .openapi("HosHours");

export type HoursBody = z.infer<typeof Hours>;

const Given = z.object(hoursFields);
export const toInput = (h: z.infer<typeof Given>): HoursInput => ({
  ...h,
  asOf: h.asOf ? new Date(h.asOf) : undefined,
  restingSince: h.restingSince ? new Date(h.restingSince) : null,
  split: h.split ? { ...h.split, endedAt: new Date(h.split.endedAt) } : h.split,
});
