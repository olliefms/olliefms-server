import type { INSPECTION_KINDS, MaintenanceCategory, MaintenanceUnitKind } from "../db/schema/index.js";

// What a driver goes through on a truck and on a trailer (decision IR3,
// docs/design/inspection-reports.md). `required` items are the parts 49 CFR
// 396.11(a)(1) names, those a trailer has for a trailer: a report must answer
// each. The rest are ours, asked for and not insisted on. A company adds its
// own after them (checklist.ts) and can take none of these away.

export type InspectionItem = {
  key: string;
  label: string;
  // What a defect on it is filed under.
  category: MaintenanceCategory;
  required: boolean;
};

const item = (
  key: string,
  label: string,
  category: MaintenanceCategory,
  required = true,
): InspectionItem => ({
  key,
  label,
  category,
  required,
});

export const STANDARD_ITEMS: Readonly<Record<MaintenanceUnitKind, readonly InspectionItem[]>> = {
  truck: [
    item("service_brakes", "Service brakes, with trailer brake connections", "brakes"),
    item("parking_brake", "Parking brake", "brakes"),
    item("steering", "Steering", "repair"),
    item("lights", "Lights and reflectors", "electrical"),
    item("tires", "Tires", "tires"),
    item("horn", "Horn", "electrical"),
    item("wipers", "Windshield wipers", "body"),
    item("mirrors", "Mirrors", "body"),
    item("coupling", "Coupling devices", "repair"),
    item("wheels", "Wheels and rims", "tires"),
    item("emergency_equipment", "Emergency equipment", "other"),
    item("leaks", "Leaks and fluid levels", "engine", false),
    item("other", "Anything else", "other", false),
  ],
  trailer: [
    item("service_brakes", "Brakes and brake connections", "brakes"),
    item("lights", "Lights and reflectors", "electrical"),
    item("tires", "Tires", "tires"),
    item("coupling", "Coupling devices", "repair"),
    item("wheels", "Wheels and rims", "tires"),
    item("landing_gear", "Landing gear", "repair", false),
    item("body_and_doors", "Body, floor and doors", "body", false),
    item("other", "Anything else", "other", false),
  ],
};

// The words a signature stands under, kept with the report as they were
// signed (49 CFR 396.11(a)(2)(ii), 396.13). A report already signed keeps its
// own. An app without signal may still show the old words after a change, so
// the first change must also let a report say which words it was signed under.
export const REPORT_STATEMENTS: Record<(typeof INSPECTION_KINDS)[number], string> = {
  pre_trip:
    "I inspected the vehicles on this report before driving them. Every defect I found or was told of that could " +
    "affect safety or cause a breakdown is listed, and any co-driver agrees. I will not drive a vehicle marked " +
    "unsafe here.",
  post_trip:
    "I inspected the vehicles on this report at the end of my work with them. Every defect I found or was told of " +
    "that could affect safety or cause a breakdown is listed, and any co-driver agrees.",
};
export const REVIEW_STATEMENT =
  "I reviewed this report, and I acknowledge the carrier's certification for each defect it shows as repaired or as " +
  "needing no repair. I will not drive a vehicle I am not satisfied is safe.";
