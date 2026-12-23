import { sql } from "drizzle-orm";
import { type AnyPgColumn, check } from "drizzle-orm/pg-core";

// Whose number a trip's or load's miles are: a person's, or the truck route's
// (src/routing/).
export const MILES_SOURCES = ["entered", "calculated"] as const;
export type MilesSource = (typeof MILES_SOURCES)[number];

export const milesSourceChecks = (name: string, miles: AnyPgColumn, source: AnyPgColumn) => [
  check(`${name}_source_known`, sql`${source} in ('entered', 'calculated')`),
  check(`${name}_source_whole`, sql`${miles} is not null or ${source} is distinct from 'calculated'`),
];

// Whose number it is; null with none. One that doesn't say is a person's
// (written before migration 0089).
export const milesSourceOf = (miles: string | null, source: MilesSource | null): MilesSource | null =>
  miles === null ? null : (source ?? "entered");
