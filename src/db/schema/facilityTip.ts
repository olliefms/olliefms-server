import { sql } from "drizzle-orm";
import { check, doublePrecision, index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { driver } from "./driver.js";
import { facility } from "./facility.js";
import { principal } from "./principal.js";
import { trip } from "./trip.js";

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// What a tip is about, in the order an app shows them, and the quick answers
// each takes (none: it is told in words). Two different answers on a topic
// marked exclusive can't both be right (TP6).
export const TIP_TOPICS = {
  // Something that can hurt someone or a truck: a low wire, a gate trucks can't use.
  hazard: { answers: [], exclusive: false },
  // Where trucks go in: the gate, which street.
  entrance: { answers: [], exclusive: false },
  check_in: { answers: [], exclusive: false },
  // Where to wait before the appointment.
  waiting: { answers: ["on_site", "nearby", "none"], exclusive: true },
  backing: { answers: ["easy", "tight", "blind_side"], exclusive: false },
  restroom: { answers: ["inside", "portable", "none"], exclusive: true },
  overnight_parking: { answers: ["yes", "ask_first", "no"], exclusive: true },
  // Paid unloaders.
  lumper: { answers: ["required", "optional", "none"], exclusive: true },
  scale: { answers: ["yes", "no"], exclusive: true },
  // Vest, hard hat, boots.
  safety_gear: { answers: [], exclusive: false },
  other: { answers: [], exclusive: false },
} as const satisfies Record<string, { answers: readonly string[]; exclusive: boolean }>;
export type TipTopic = keyof typeof TIP_TOPICS;
export const TIP_TOPIC_NAMES = Object.keys(TIP_TOPICS) as [TipTopic, ...TipTopic[]];
export type TipAnswer = (typeof TIP_TOPICS)[TipTopic]["answers"][number];
export const TIP_ANSWERS = [...new Set(Object.values(TIP_TOPICS).flatMap((t) => [...t.answers]))] as [
  TipAnswer,
  ...TipAnswer[],
];

// Whether a driver (or a truck's tablet) left it, or the office.
export const TIP_SOURCES = ["crew", "office"] as const;
export type TipSource = (typeof TIP_SOURCES)[number];

export const TIP_VERDICTS = ["confirm", "outdated"] as const;
export type TipVerdict = (typeof TIP_VERDICTS)[number];

// What one driver tells the next about a facility. How far to trust it is
// worked out when read (src/facilityTips/standing.ts), never stored. Hidden,
// never deleted. src/facilityTips/store.ts writes both tables.
export const facilityTip = pgTable(
  "facility_tip",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    facilityId: uuid("facility_id")
      .notNull()
      .references(() => facility.id),
    // The trip it was left on; null for one the office left.
    tripId: uuid("trip_id").references(() => trip.id, { onDelete: "set null" }),
    source: text("source", { enum: TIP_SOURCES }).notNull(),
    topic: text("topic", { enum: TIP_TOPIC_NAMES }).notNull(),
    answer: text("answer", { enum: TIP_ANSWERS }),
    text: text("text"),
    // The spot it is about, such as the gate.
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    // When what it says was written, or checked by the office. Votes before it
    // were about something else and don't count.
    basisAt: timestamp("basis_at", { withTimezone: true }).notNull(),
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    checkedBy: uuid("checked_by").references(() => principal.id),
    hiddenAt: timestamp("hidden_at", { withTimezone: true }),
    hiddenBy: uuid("hidden_by").references(() => principal.id),
    hiddenReason: text("hidden_reason"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    // The driver who left it: the caller, or the one driver seated in a tablet's truck.
    driverId: uuid("driver_id").references(() => driver.id),
    // A truck device's tip: the drivers seated when it was left.
    onBehalfOf: uuid("on_behalf_of").array(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("facility_tip_facility_idx").on(t.facilityId),
    index("facility_tip_created_by_idx").on(t.createdBy, t.createdAt),
    check("facility_tip_source_known", sql`${t.source} in (${listOf(TIP_SOURCES)})`),
    check("facility_tip_topic_known", sql`${t.topic} in (${listOf(TIP_TOPIC_NAMES)})`),
    check("facility_tip_answer_known", sql`${t.answer} is null or ${t.answer} in (${listOf(TIP_ANSWERS)})`),
    check(
      "facility_tip_says_something",
      sql`${t.answer} is not null or ${t.text} is not null or ${t.lat} is not null`,
    ),
    check("facility_tip_coordinates_paired", sql`(${t.lat} is null) = (${t.lng} is null)`),
    check("facility_tip_lat_range", sql`${t.lat} is null or ${t.lat} between -90 and 90`),
    check("facility_tip_lng_range", sql`${t.lng} is null or ${t.lng} between -180 and 180`),
    check("facility_tip_checked_whole", sql`(${t.checkedAt} is null) = (${t.checkedBy} is null)`),
    check(
      "facility_tip_hidden_whole",
      sql`(${t.hiddenAt} is null) = (${t.hiddenBy} is null) and (${t.hiddenAt} is null) = (${t.hiddenReason} is null)`,
    ),
  ],
);

// What people said of a tip, a row each time: the last one a person said
// counts.
export const facilityTipVote = pgTable(
  "facility_tip_vote",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    tipId: uuid("tip_id")
      .notNull()
      .references(() => facilityTip.id),
    tripId: uuid("trip_id").references(() => trip.id, { onDelete: "set null" }),
    verdict: text("verdict", { enum: TIP_VERDICTS }).notNull(),
    // For the office: what is different now.
    note: text("note"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    driverId: uuid("driver_id").references(() => driver.id),
    onBehalfOf: uuid("on_behalf_of").array(),
    at: timestamp("at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("facility_tip_vote_tip_idx").on(t.tipId, t.at),
    index("facility_tip_vote_created_by_idx").on(t.createdBy, t.at),
    check("facility_tip_vote_verdict_known", sql`${t.verdict} in (${listOf(TIP_VERDICTS)})`),
  ],
);
