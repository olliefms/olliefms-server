import { createHash } from "node:crypto";
import type { RateItemType } from "../db/schema/index.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { stateTimeZone } from "../geocoding/stateZones.js";
import { timeZoneAt } from "../geocoding/timezone.js";
import { isTimeZone } from "../http/fields.js";
import { instantOf, parseAppointment } from "../loads/time.js";
import { type Address, addressAt, parseAddress } from "./address.js";
import {
  badJson,
  day,
  jsonList,
  jsonObject,
  line,
  num,
  type Raw,
  str,
  type V2Export,
  type V2Table,
  when,
} from "./read.js";
import { emptyRows, type ImportedTable, type Rows } from "./tables.js";

// Turns a v2 export into the v3 rows it becomes. Pure: no database, no clock
// but the one given, and the same export always gives the same rows with the
// same ids. What each v2 field becomes, and why: docs/design/v2-migration.md.

export type Severity =
  // Someone should look at this record after the import.
  | "check"
  // Imported, but not as v2 had it.
  | "changed"
  // Has no place in v3; kept with the original record only.
  | "kept_aside";
export type Issue = { severity: Severity; code: string; what: string; record: string; v2Id: string | null };

export type PersonRef = { kind: "fleet_user" | typeof DRIVER_KIND | "importer"; id: string };
// A file as v3 keeps it. A text file becomes a PDF, so its checksum changes.
// `unshown`: the share of a text file's characters that PDF cannot show.
export type V2File = { sha256: string; mediaType: string; size: number; fromText: boolean; unshown?: number };

const LEFT_OUT = {
  missing: "its file is not in v2's folder, or is not what v2 stored",
  too_large: "it is larger than an upload may be",
  unsupported: "v3 keeps PDF, JPEG, PNG, HEIC, WebP and TIFF files, and plain text as a PDF",
  text_empty: "it is a text file with nothing in it",
  text_encoded: "it is called text but holds something else, such as an encoded attachment",
  text_long: "it is a text file too long to make a PDF of (512 KB or 200 pages)",
};
export type LeftOut = keyof typeof LEFT_OUT;

export type PlanOptions = {
  // The tenant: a rehearsal in one tenant shares no id with another.
  namespace: string;
  now: Date;
  // The first day whose unsettled pay v3 still owes. "all": every item;
  // "none": v2 paid them all.
  payFrom: string | "all" | "none" | null;
  termsDays: number | null;
  // v2 customer name (as customerKey) to the name to use.
  customerMap: ReadonlyMap<string, string>;
  // The v3 principal for a v2 person, and for the import itself.
  principalOf(person: PersonRef): string;
  // What became of each file, by its checksum in v2.
  files: ReadonlyMap<string, V2File | LeftOut>;
};

export type Money = { label: string; v2: number; v3: number };
export type Unpaid = { label: string; driver: string; on: string; amount: number };
// What v2 paid for a trip, in dollars, by part.
export type V2Pay = {
  tripId: string;
  tripNumber: string;
  driverId: string;
  total: number;
  loaded: number;
  deadhead: number;
  extraStops: number;
  detention: number;
};
export type Plan = {
  rows: Rows;
  // v3 row id to the v2 record it came from.
  origin: Map<string, { table: V2Table; id: string }>;
  previousTrips: Array<{ id: string; previousTripId: string }>;
  toGeocode: string[];
  blobs: Map<string, V2File>;
  issues: Issue[];
  // Completed or released trips and reviewed expenses v2 never marked paid.
  unsettled: Unpaid[];
  // Money v2 never marked as billed: delivered and TONU loads, and open
  // administrative ones, which v2 bills without delivering.
  unbilled: Array<{ label: string; customer: string; amount: number }>;
  // What v2 works out as the pay of each trip v3 will still pay.
  v2Pay: V2Pay[];
  totals: Money[];
};

const cents = (n: number) => Math.round((n + Number.EPSILON * Math.sign(n)) * 100);
const money = (c: number) => (c / 100).toFixed(2);
const HOUR = 3_600_000;

export const customerKey = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

// An id made from the v2 record: the same on every import, and, being a
// UUIDv7 of the time v2 made the record, listed in v2's order.
export function derivedId(namespace: string, table: string, key: string, at: Date): string {
  const h = createHash("sha256").update(`olliefms-v2:${namespace}:${table}:${key}`).digest();
  h.writeUIntBE(Math.max(0, at.getTime()), 0, 6);
  h.writeUInt8((h.readUInt8(6) & 0x0f) | 0x70, 6);
  h.writeUInt8((h.readUInt8(8) & 0x3f) | 0x80, 8);
  const x = h.toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

const dayIn = (at: Date, zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(at);
const joined = (...parts: Array<string | null | undefined | false>) =>
  parts.filter(Boolean).join("\n\n") || null;
const tagsOf = (v: unknown) => [
  ...new Set(
    jsonList<unknown>(v)
      .map((t) => line(t)?.toLowerCase())
      .filter((t): t is string => !!t),
  ),
];
const idsOf = (v: unknown) => [
  ...new Set(jsonList<unknown>(v).filter((x): x is string => typeof x === "string")),
];

// What a revenue line is for, from its words: v2 lines had only a description.
export function rateItemType(description: string | null): RateItemType {
  const d = (description ?? "").toLowerCase();
  const rules: Array<[RegExp, RateItemType]> = [
    [/\btonu\b|truck ordered/, "tonu"],
    [/fuel|\bfsc\b/, "fuel_surcharge"],
    [/detention/, "detention"],
    [/layover/, "layover"],
    [/lumper/, "lumper"],
    [/stop.?off|extra stop|additional stop/, "stop_off"],
    [/line.?haul|\bfreight\b|flat rate|base rate|all.?in/, "linehaul"],
    [/accessorial|tarp|toll|driver assist|layover|wait|scale|reconsign|divert|deadhead|empty/, "accessorial"],
  ];
  return rules.find(([re]) => re.test(d))?.[1] ?? "other";
}

function trailerType(text: string | null) {
  const t = (text ?? "")
    .toLowerCase()
    .replace(/[^a-z]+/g, " ")
    .trim();
  if (/reefer|refrig/.test(t)) return "reefer";
  if (/conestoga/.test(t)) return "conestoga";
  if (/step/.test(t)) return "step_deck";
  if (/double drop|lowboy|low boy|rgn/.test(t)) return "double_drop";
  if (/flat/.test(t)) return "flatbed";
  if (/tank/.test(t)) return "tanker";
  if (/hopper|grain/.test(t)) return "hopper";
  if (/dump/.test(t)) return "dump";
  if (/chassis|container|intermodal/.test(t)) return "container_chassis";
  if (/car haul|auto/.test(t)) return "car_hauler";
  if (/dry|van/.test(t)) return "dry_van";
  return null;
}

const DOCUMENT_WORDS: Array<[RegExp, string]> = [
  [/rate.?con|rate.?confirmation|ratecon|\brc\b/, "rate_confirmation"],
  [/\bpod\b|proof.?of.?delivery/, "pod"],
  [/\bbol\b|bill.?of.?lading|\bsbol\b/, "bol"],
  [/lumper/, "lumper_receipt"],
  [/scale|\bcat\b/, "scale_ticket"],
  [/fuel/, "fuel_receipt"],
  [/toll/, "toll_receipt"],
  [/parking/, "parking_receipt"],
  [/registration|cab.?card/, "registration"],
  [/insurance/, "insurance"],
  [/inspection/, "inspection"],
  [/medical/, "medical_card"],
  [/licen[cs]e|\bcdl\b/, "license"],
  [/permit/, "permit"],
  [/invoice/, "invoice_backup"],
  [/receipt|expense/, "receipt"],
];
// Delivery papers, which a driver handles anyway. Anything else v2 kept from
// drivers stays kept from them (typed invoice_backup, which needs rates:read).
const DRIVER_PAPERS = new Set(["pod", "bol"]);

export function documentType(name: string | null, tags: string[]): string {
  const doctype = tags.find((t) => t.startsWith("doctype:"))?.slice(8);
  const words = [doctype, ...tags.filter((t) => !t.includes(":")), name]
    .filter((w): w is string => !!w)
    .map((w) => w.toLowerCase().replace(/[_\-.]+/g, " "));
  for (const w of words) {
    const hit = DOCUMENT_WORDS.find(([re]) => re.test(w));
    if (hit) return hit[1];
  }
  return "other";
}

const EXPENSE_CATEGORY: Record<string, string> = { tolls: "toll", scales: "scale" };
const MAINTENANCE_CATEGORY: Record<string, string> = { tire: "tires" };
const KNOWN_EXPENSE = ["fuel", "toll", "scale", "lumper", "parking", "repair", "supplies", "permit", "other"];
const KNOWN_MAINTENANCE = [
  "preventive_maintenance",
  "inspection",
  "oil_change",
  "tires",
  "brakes",
  "repair",
  "other",
];
const SERVICE_KINDS = ["pickup", "delivery", "relay", "empty_move"];
const OWN_KINDS = ["relay", "empty_move", "fuel", "terminal", "maintenance", "waypoint"];

type Rates = {
  loadedRatePerMile: string | null;
  deadheadRatePerMile: string | null;
  extraStopFee: string | null;
  detentionRatePerHour: string | null;
  freeDwellMinutes: number | null;
};
const rate = (v: unknown) => {
  const n = num(v);
  return n === null || n < 0 || n >= 10_000 ? null : n.toFixed(4);
};
const minutes = (v: unknown, max = 10_080) => {
  const n = num(v);
  return n === null || n < 0 ? null : Math.min(max, Math.round(n));
};
const ratesOf = (r: Raw): Rates => ({
  loadedRatePerMile: rate(r.loaded_rate_per_mile),
  deadheadRatePerMile: rate(r.deadhead_rate_per_mile),
  extraStopFee: rate(r.extra_stop_fee),
  detentionRatePerHour: rate(r.detention_rate_per_hour),
  freeDwellMinutes: minutes(r.free_dwell_minutes),
});
const RATE_FIELDS = [
  "loadedRatePerMile",
  "deadheadRatePerMile",
  "extraStopFee",
  "detentionRatePerHour",
  "freeDwellMinutes",
] as const;

export function buildPlan(v2: V2Export, o: PlanOptions): Plan {
  const idFor = (table: string, key: string, at: Date) => derivedId(o.namespace, table, key, at);
  const rows = emptyRows();
  const origin: Plan["origin"] = new Map();
  const issues: Issue[] = [];
  const previousTrips: Plan["previousTrips"] = [];
  const toGeocode: string[] = [];
  const blobs = new Map<string, V2File>();
  const unsettled: Unpaid[] = [];
  const unbilled: Plan["unbilled"] = [];
  const v2Pay: V2Pay[] = [];
  const me = o.principalOf({ kind: "importer", id: "importer" });

  const note = (severity: Severity, code: string, what: string, record: string, v2Id: string | null) =>
    issues.push({ severity, code, what, record, v2Id });
  const put = <T extends ImportedTable>(
    table: T,
    row: Rows[T][number],
    from?: { table: V2Table; id: string },
  ) => {
    (rows[table] as unknown[]).push(row);
    if (from) origin.set((row as { id: string }).id, from);
  };
  const created = (r: Raw) => when(r.created_at) ?? when(r.updated_at) ?? o.now;
  const stamps = (r: Raw) => {
    const createdAt = created(r);
    return { createdAt, updatedAt: when(r.updated_at) ?? createdAt };
  };
  const idOf = (table: V2Table, r: Raw) => idFor(table, r.id as string, created(r));

  for (const table of [
    "facilities",
    "drivers",
    "loads",
    "trips",
    "maintenance",
    "expenses",
    "blobs",
  ] as const) {
    for (const r of v2.tables[table]) {
      for (const c of [
        "contacts",
        "tags",
        "blob_ids",
        "stops",
        "rate_items",
        "quoted_rate_items",
        "trailer_ids",
        "current_trailer_ids",
      ]) {
        if (badJson(r[c]))
          note(
            "check",
            "unreadable",
            `its ${c} could not be read in v2's data`,
            `${table} ${r.id}`,
            r.id as string,
          );
      }
    }
  }

  // ---- the event journal: when things happened ----
  const history = new Map<string, Array<{ type: string; at: Date; payload: Raw | null }>>();
  for (const e of v2.tables.events) {
    const at = when(e.occurred_at);
    const id = str(e.entity_id);
    const type = str(e.event_type);
    if (!at || !id || !type) continue;
    const list = history.get(id) ?? [];
    list.push({ type, at, payload: jsonObject(e.payload) });
    history.set(id, list);
  }
  for (const list of history.values()) list.sort((a, b) => a.at.getTime() - b.at.getTime());
  const last = (id: string, ...types: string[]) =>
    history.get(id)?.findLast((e) => types.includes(e.type)) ?? null;

  // ---- terminals ----
  const defaults = v2.tables.terminals.filter((t) => t.is_default === true);
  const home = defaults[0] ?? v2.tables.terminals[0];
  if (defaults.length > 1) {
    note(
      "check",
      "default_terminal",
      "v2 had several default terminals; the first is the default now",
      line(home?.name) ?? "",
      null,
    );
  }
  const homeZone = str(home?.timezone);
  const fleetZone = homeZone && isTimeZone(homeZone) ? homeZone : "America/Chicago";
  const priced = [...v2.tables.terminals, ...v2.tables.drivers, ...v2.tables.trips].some((r) =>
    ["loaded_rate_per_mile", "deadhead_rate_per_mile", "extra_stop_fee", "detention_rate_per_hour"].some(
      (f) => (num(r[f]) ?? 0) > 0,
    ),
  );
  const terminalId = new Map<string, string>();
  const terminalRates = new Map<string, Rates>();
  const terminalNames = new Set<string>();

  // ---- facilities ----
  type Site = { id: string; zone: string | null; name: string };
  const sites = new Map<string, Site>();
  const madeSites = new Map<string, Site>();
  function siteOf(
    id: string,
    name: string,
    texts: Array<string | null>,
    at: {
      lat: number | null;
      lng: number | null;
      geocoded: boolean;
      geocodedAt: Date;
      matched: string | null;
    },
    rest: Partial<Rows["facility"][number]>,
    from: { table: V2Table; id: string } | undefined,
  ): Site {
    const located =
      at.lat !== null &&
      at.lng !== null &&
      Math.abs(at.lat) <= 90 &&
      Math.abs(at.lng) <= 180 &&
      (at.lat !== 0 || at.lng !== 0);
    const lat = located ? at.lat : null;
    const lng = located ? at.lng : null;
    let parsed: Address | null = null;
    for (const t of texts) parsed ??= parseAddress(t);
    const place = parsed ?? addressAt(texts.find((t) => t) ?? null, lat, lng);
    if (!parsed) {
      note(
        "check",
        "address",
        place
          ? "its address could not be split into parts; the town and state are the ones at its coordinates"
          : "its address could not be read; the town and state say Unknown",
        name,
        from?.id ?? null,
      );
    }
    const spot = place ?? {
      line1: texts.find((t) => t) ?? "Unknown",
      line2: null,
      city: "Unknown",
      state: "Unknown",
      postalCode: null,
      country: "US",
    };
    const found = lat !== null && lng !== null ? timeZoneAt(lat, lng) : null;
    const byState = found ? null : stateTimeZone(spot.country, spot.state);
    const tags = [...((rest.tags as string[] | undefined) ?? [])];
    if (!parsed) tags.push("check address");
    put(
      "facility",
      {
        id,
        name,
        addressLine1: spot.line1,
        addressLine2: spot.line2,
        city: spot.city,
        state: spot.state,
        postalCode: spot.postalCode,
        country: spot.country,
        lat,
        lng,
        // An address nobody could read would only fail to geocode.
        geocodeStatus: located ? (at.geocoded ? "geocoded" : "manual") : place ? "pending" : "not_found",
        geocodeSource:
          located && at.geocoded
            ? at.matched && at.matched === at.matched.toUpperCase()
              ? "census"
              : "nominatim"
            : null,
        geocodedAddress: located && at.geocoded ? at.matched : null,
        geocodedAt: located && at.geocoded ? at.geocodedAt : null,
        timezone: found ?? byState,
        timezoneSource: found ? "coordinates" : byState ? "state" : null,
        createdBy: me,
        ...rest,
        tags,
      },
      from,
    );
    if (!located && place) toGeocode.push(id);
    return { id, zone: found ?? byState, name };
  }
  for (const f of v2.tables.facilities) {
    const { createdAt, updatedAt } = stamps(f);
    const contacts = jsonList(f.contacts)
      .map((c) => {
        const out: Record<string, string> = {};
        for (const [to, from] of [
          ["name", "name"],
          ["role", "title"],
          ["phone", "phone"],
          ["email", "email"],
          ["notes", "notes"],
        ] as const) {
          const v = str(c[from]);
          if (v) out[to] = v;
        }
        // v2 gave drivers every contact with a phone number.
        return out.phone ? { ...out, forDrivers: true } : out;
      })
      .filter((c) => Object.keys(c).length);
    const normalized = str(f.normalized_address);
    const id = f.id as string;
    sites.set(
      id,
      siteOf(
        idOf("facilities", f),
        line(f.name) ?? "Unnamed facility",
        [str(f.address), normalized],
        {
          lat: num(f.lat),
          lng: num(f.lng),
          geocoded: f.geocode_status === "ready",
          geocodedAt: updatedAt,
          matched: normalized,
        },
        {
          notes: str(f.notes),
          tags: tagsOf(f.tags),
          contacts,
          archivedAt: f.archived === true ? updatedAt : null,
          createdAt,
          updatedAt,
        },
        { table: "facilities", id },
      ),
    );
  }
  // v2 deletes some records for good while others still name them. The record
  // is put back, archived, so what names it still does.
  function gone(kind: string, id: string) {
    note(
      "changed",
      "deleted_record",
      `v2 had deleted this ${kind} while other records still named it; it is back as an archived one`,
      `${kind} ${id.slice(0, 8)}`,
      id,
    );
    return `Deleted ${kind} (v2 ${id.slice(0, 8)})`;
  }
  const NOWHERE = { lat: null, lng: null, geocoded: false, geocodedAt: o.now, matched: null };
  function facilityOf(id: string, at: Date): Site {
    const known = sites.get(id);
    if (known) return known;
    const made = siteOf(
      idFor("facilities", id, at),
      gone("facility", id),
      [],
      NOWHERE,
      { archivedAt: o.now, createdAt: at, updatedAt: at },
      undefined,
    );
    sites.set(id, made);
    return made;
  }
  function namedSite(name: string | null, address: string | null, at: Date): Site | null {
    if (!name && !address) return null;
    const key = `${(name ?? "").toLowerCase()}|${(address ?? "").toLowerCase()}`;
    const known = madeSites.get(key);
    if (known) return known;
    const made = siteOf(
      idFor("named_facility", key, at),
      name ?? (address as string),
      [address, name],
      NOWHERE,
      { createdAt: at, updatedAt: at },
      undefined,
    );
    note(
      "changed",
      "stop_facility",
      "a trip stop in v2 had only a name or an address; it has a facility now",
      made.name,
      null,
    );
    madeSites.set(key, made);
    return made;
  }

  for (const t of v2.tables.terminals) {
    const { createdAt, updatedAt } = stamps(t);
    const id = idOf("terminals", t);
    const base = line(t.name) ?? "Terminal";
    let name = base;
    for (let n = 2; terminalNames.has(name.toLowerCase()); n++) name = `${base} (${n})`;
    if (name !== base)
      note("changed", "duplicate_name", `renamed ${name}: two terminals had one name`, base, t.id as string);
    terminalNames.add(name.toLowerCase());
    const zone = str(t.timezone);
    const zoned = zone && isTimeZone(zone);
    if (!zoned)
      note(
        "check",
        "timezone",
        `its time zone ${zone ?? "(none)"} is not known; ${fleetZone} is used`,
        name,
        t.id as string,
      );
    const address = str(t.address);
    let facilityId: string | null = null;
    if (address && parseAddress(address)) {
      facilityId = siteOf(
        idFor("terminal_facility", t.id as string, createdAt),
        name,
        [address],
        NOWHERE,
        { createdAt, updatedAt },
        undefined,
      ).id;
    }
    const rates: Rates = priced
      ? ratesOf(t)
      : {
          loadedRatePerMile: null,
          deadheadRatePerMile: null,
          extraStopFee: null,
          detentionRatePerHour: null,
          freeDwellMinutes: null,
        };
    terminalId.set(t.id as string, id);
    terminalRates.set(t.id as string, rates);
    put(
      "terminal",
      {
        id,
        name,
        facilityId,
        timezone: zoned ? zone : fleetZone,
        notes: address && !facilityId ? `Address: ${address}` : null,
        ...rates,
        // v2 paid detention however late the truck came, and no flat amount
        // for a truck ordered and not used. Left unset, v3 could not price those trips.
        ...(priced ? { lateGraceMinutes: 1440, tonuPay: "0" } : {}),
        isDefault: t === home,
        createdBy: me,
        createdAt,
        updatedAt,
      },
      { table: "terminals", id: t.id as string },
    );
  }

  // ---- trucks and trailers ----
  const truckId = new Map<string, string>();
  const trailerId = new Map<string, string>();
  const units = new Set<string>();
  function unitNumber(kind: string, given: string | null, owner: string, active: boolean, v2Id: string) {
    const base = given ?? "No number";
    if (!active) return base;
    let unit = base;
    for (let n = 2; units.has(`${kind}|${owner}|${unit.toLowerCase()}`); n++) unit = `${base}-${n}`;
    units.add(`${kind}|${owner}|${unit.toLowerCase()}`);
    if (unit !== base)
      note(
        "changed",
        "duplicate_number",
        `is now ${unit}: two active ${kind}s had one number`,
        `${kind} ${base}`,
        v2Id,
      );
    return unit;
  }
  const year = (v: unknown) => {
    const n = num(v);
    return n !== null && Number.isInteger(n) && n >= 1900 && n <= 2100 ? n : null;
  };
  const equipment = (r: Raw) => {
    const { createdAt, updatedAt } = stamps(r);
    return {
      year: year(r.year),
      make: line(r.make),
      vin: line(r.vin)?.toUpperCase() ?? null,
      plate: line(r.plate)?.toUpperCase() ?? null,
      plateState: line(r.plate_state)?.toUpperCase() ?? null,
      notes: str(r.notes),
      outOfServiceAt: r.status === "out_of_service" ? updatedAt : null,
      outOfServiceReason: r.status === "out_of_service" ? "Out of service in v2, which kept no reason" : null,
      archivedAt: r.status === "inactive" ? updatedAt : null,
      createdBy: me,
      createdAt,
      updatedAt,
    };
  };
  for (const t of v2.tables.trucks) {
    const id = idOf("trucks", t);
    truckId.set(t.id as string, id);
    put(
      "truck",
      {
        id,
        ...equipment(t),
        model: line(t.model),
        unitNumber: unitNumber("truck", line(t.unit_number), "", t.status !== "inactive", t.id as string),
      },
      { table: "trucks", id: t.id as string },
    );
  }
  for (const t of v2.tables.trailers) {
    const id = idOf("trailers", t);
    trailerId.set(t.id as string, id);
    const owner = ["fleet", "carrier", "customer", "other"].includes(t.owner as string)
      ? (t.owner as string)
      : "other";
    const ownerName = owner === "fleet" ? null : line(t.owner_name);
    const type = trailerType(line(t.trailer_type));
    const length = num(t.length_ft);
    const unit = line(t.unit_number);
    if (!type)
      note(
        "check",
        "trailer_type",
        `its type ${line(t.trailer_type) ?? "(none)"} is recorded as other`,
        `trailer ${unit}`,
        t.id as string,
      );
    put(
      "trailer",
      {
        id,
        ...equipment(t),
        type: type ?? "other",
        lengthFeet: length !== null && length > 0 && length <= 100 ? length : null,
        ownership: owner,
        ownerName,
        unitNumber: unitNumber(
          "trailer",
          unit,
          (ownerName ?? "").toLowerCase(),
          t.status !== "inactive",
          t.id as string,
        ),
      },
      { table: "trailers", id: t.id as string },
    );
  }
  function assetOf(kind: "truck" | "trailer", id: string, at: Date): string {
    const ids = kind === "truck" ? truckId : trailerId;
    const known = ids.get(id);
    if (known) return known;
    const made = idFor(`${kind}s`, id, at);
    const common = {
      id: made,
      unitNumber: gone(kind, id),
      archivedAt: o.now,
      createdBy: me,
      createdAt: at,
      updatedAt: at,
    };
    if (kind === "truck") put("truck", common);
    else put("trailer", { ...common, type: "other" });
    ids.set(id, made);
    return made;
  }

  // ---- drivers ----
  type Driver = { id: string; name: string; rates: Rates; terminal: string | null; zone: string };
  const drivers = new Map<string, Driver>();
  const zoneOfTerminal = (id: string | null) => {
    const zone = str(v2.tables.terminals.find((t) => t.id === id)?.timezone);
    return zone && isTimeZone(zone) ? zone : fleetZone;
  };
  const seats = new Map<string, number>();
  const hooked = new Set<string>();
  for (const d of v2.tables.drivers) {
    const { createdAt, updatedAt } = stamps(d);
    const id = idOf("drivers", d);
    const v2Id = d.id as string;
    const name = line(d.name) ?? "Unnamed driver";
    // A v2 driver with no terminal was paid by the default one.
    const wanted = str(d.terminal_id);
    const terminal = wanted && terminalId.has(wanted) ? wanted : ((home?.id as string | undefined) ?? null);
    const archived = d.status === "inactive";
    const rates = ratesOf(d);
    drivers.set(v2Id, { id, name, rates, terminal, zone: zoneOfTerminal(terminal) });
    const expiry = str(d.license_expiry);
    if (expiry && !day(expiry))
      note("check", "date", `the licence expiry ${expiry} is not a date`, name, v2Id);
    put(
      DRIVER_KIND,
      {
        id,
        name,
        terminalId: terminal ? (terminalId.get(terminal) as string) : null,
        phone: line(d.phone),
        email: line(d.email)?.toLowerCase() ?? null,
        licenseNumber: line(d.license_number),
        licenseState: line(d.license_state)?.toUpperCase() ?? null,
        licenseExpiresOn: day(expiry),
        notes: str(d.notes),
        ...rates,
        archivedAt: archived ? updatedAt : null,
        createdBy: me,
        createdAt,
        updatedAt,
      },
      { table: "drivers", id: v2Id },
    );
    const inTruck = str(d.current_truck_id);
    if (!archived && inTruck) {
      const truck = v2.tables.trucks.find((t) => t.id === inTruck);
      const taken = seats.get(inTruck) ?? 0;
      if (!truck || truck.status === "inactive" || taken >= 2) {
        note(
          "check",
          "seat",
          "was not seated: the truck is archived, gone or already has two drivers",
          name,
          v2Id,
        );
      } else {
        const at = truckId.get(inTruck) as string;
        seats.set(inTruck, taken + 1);
        put("truck_seat", {
          id: idFor("truck_seat", v2Id, o.now),
          truckId: at,
          driverId: id,
          seatedAt: o.now,
          seatedBy: me,
        });
        for (const t of idsOf(d.current_trailer_ids)) {
          const trailer = trailerId.get(t);
          const position = rows.trailer_hitch.filter((h) => h.truckId === at).length;
          if (!trailer || hooked.has(t)) continue;
          if (position >= 3 || v2.tables.trailers.find((x) => x.id === t)?.status === "inactive") {
            note(
              "check",
              "hitch",
              "one of the truck's trailers was not hooked: archived, or a fourth one",
              name,
              v2Id,
            );
            continue;
          }
          hooked.add(t);
          put("trailer_hitch", {
            id: idFor("trailer_hitch", t, o.now),
            trailerId: trailer,
            truckId: at,
            position,
            hookedAt: o.now,
            hookedBy: me,
          });
        }
      }
    }
  }
  function driverOf(v2Id: string, at: Date): Driver {
    const known = drivers.get(v2Id);
    if (known) return known;
    const made: Driver = {
      id: idFor("drivers", v2Id, at),
      name: gone(DRIVER_KIND, v2Id),
      rates: ratesOf({}),
      terminal: (home?.id as string | undefined) ?? null,
      zone: fleetZone,
    };
    put(DRIVER_KIND, {
      id: made.id,
      name: made.name,
      terminalId: made.terminal ? (terminalId.get(made.terminal) as string) : null,
      archivedAt: o.now,
      createdBy: me,
      createdAt: at,
      updatedAt: at,
    });
    drivers.set(v2Id, made);
    return made;
  }

  // ---- customers: v2 kept a name on each load ----
  const customers = new Map<string, { id: string; name: string }>();
  const loose = new Map<string, Set<string>>();
  function customerOf(given: string | null, at: Date) {
    const typed = given ?? "Unknown customer (v2)";
    const name = o.customerMap.get(customerKey(typed)) ?? typed;
    const key = customerKey(name);
    const known = customers.get(key);
    if (known) return known;
    const made = { id: idFor("customer", key, at), name };
    customers.set(key, made);
    put("customer", {
      id: made.id,
      name,
      paymentTermsDays: o.termsDays,
      createdBy: me,
      createdAt: at,
      updatedAt: at,
    });
    const near = key
      .replace(/[^a-z0-9 ]/g, "")
      .replace(/\b(inc|llc|ltd|co|corp|corporation|company|the)\b/g, "")
      .replace(/\s+/g, "");
    loose.set(near, (loose.get(near) ?? new Set()).add(name));
    return made;
  }

  // A time v2 wrote as a wall clock in the stop's zone or, before v1.3.3, in
  // UTC with a Z. A time the clocks repeat or skip takes the first reading.
  function timeIn(given: unknown, zone: string, record: string, v2Id: string): Date | null {
    const s = str(given);
    if (!s) return null;
    const parsed = parseAppointment(s.replace(/(\.\d{3})\d+/, "$1"), zone);
    if (parsed.ok) return parsed.at;
    const wall = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(s) ? Date.parse(`${s}Z`) : Number.NaN;
    if (!Number.isNaN(wall) && new Date(wall).toISOString().startsWith(s)) {
      note(
        "changed",
        "clock_change",
        `the time ${s} falls in a clock change; the first reading is used`,
        record,
        v2Id,
      );
      return new Date(instantOf(wall, zone));
    }
    note("check", "time", `the time ${s} could not be read`, record, v2Id);
    return null;
  }
  const zoneFor = (given: unknown, site: Site | null) => {
    const zone = str(given);
    return zone && isTimeZone(zone) ? zone : (site?.zone ?? fleetZone);
  };
  const bySequence = (list: Raw[]) =>
    list
      .map((s, index) => ({ s, index }))
      .sort((a, b) => (num(a.s.sequence) ?? a.index) - (num(b.s.sequence) ?? b.index));

  // ---- loads ----
  type LoadStop = { id: string; type: string; facility: string; index: number; zone: string };
  type Load = { id: string; number: string; raw: Raw; stops: LoadStop[]; row: Rows["load"][number] };
  const loads = new Map<string, Load>();
  const tripsOf = new Map<string, Raw[]>();
  for (const t of v2.tables.trips) {
    const id = str(t.load_id);
    if (id) tripsOf.set(id, [...(tripsOf.get(id) ?? []), t]);
  }
  // blob id to what it is attached to.
  const attached = new Map<string, Array<{ field: string; id: string; name?: string }>>();
  const attach = (ids: string[], field: string, id: string, name?: string) => {
    for (const b of ids)
      attached.set(b, [...(attached.get(b) ?? []), { field, id, ...(name ? { name } : {}) }]);
  };
  for (const f of v2.tables.facilities)
    attach(idsOf(f.blob_ids), "facility", sites.get(f.id as string)?.id as string, line(f.name) ?? "");
  for (const d of v2.tables.drivers)
    attach(idsOf(d.blob_ids), "driverId", drivers.get(d.id as string)?.id as string);
  for (const t of v2.tables.trucks)
    attach(idsOf(t.blob_ids), "truckId", truckId.get(t.id as string) as string);
  for (const t of v2.tables.trailers)
    attach(idsOf(t.blob_ids), "trailerId", trailerId.get(t.id as string) as string);

  let revenue = 0;
  let billed = 0;
  let owed = 0;
  const live = new Set<string>();
  type Bill = {
    loads: Array<{ load: Load; total: number; paid: boolean; on: string | null; known: boolean; at: Date }>;
    customer: { id: string; name: string };
    number: string;
  };
  const bills = new Map<string, Bill>();
  const linesOf = new Map<string, Rows["load_rate_item"]>();

  for (const l of v2.tables.loads) {
    const { createdAt, updatedAt } = stamps(l);
    const v2Id = l.id as string;
    const id = idOf("loads", l);
    const given = line(l.load_number) ?? `V2-${v2Id.slice(0, 8)}`;
    const record = `load ${given}`;
    const status = str(l.status) ?? "planned";
    const customer = customerOf(line(l.customer_name), createdAt);
    const admin = l.kind === "administrative";
    const itsTrips = tripsOf.get(v2Id) ?? [];
    const wasTonu =
      status === "tonu" ||
      (["invoiced", "settled"].includes(status) &&
        (!!last(v2Id, "load.tonu") ||
          (itsTrips.some((t) => t.status === "tonu") &&
            itsTrips.every((t) => t.status === "tonu" || t.status === "cancelled"))));
    const cancelled = wasTonu || status === "cancelled";
    const active = !cancelled;
    let number = given;
    if (active) {
      for (let n = 2; live.has(`${customer.id}|${number.toLowerCase()}`); n++) number = `${given}-${n}`;
      live.add(`${customer.id}|${number.toLowerCase()}`);
      if (number !== given)
        note(
          "changed",
          "duplicate_number",
          `is now ${number}: ${customer.name} had two live loads with one number`,
          record,
          v2Id,
        );
    }
    const lines = (items: Raw[], table: string) =>
      items.map((item, i) => {
        const amount = num(item.amount_usd) ?? 0;
        if (Math.abs(amount * 100 - cents(amount)) > 0.001)
          note("changed", "rounded", `a revenue line of ${amount} is rounded to the cent`, record, v2Id);
        const description = str(item.description);
        return {
          id: idFor(table, `${v2Id}:${i}`, createdAt),
          loadId: id,
          position: i + 1,
          type: rateItemType(description),
          description,
          amount: money(cents(amount)),
        };
      });
    const items = lines(jsonList(l.rate_items), "load_rate_item");
    const quoted = lines(jsonList(l.quoted_rate_items), "load_booked_rate_item");
    const total = items.reduce((sum, i) => sum + cents(Number(i.amount)), 0);
    revenue += total;
    const weight = num(l.weight_lbs);
    const miles = num(l.miles);
    const reason = str(l.cancellation_reason);
    const cancelEvent = last(v2Id, wasTonu ? "load.tonu" : "load.cancelled");
    const stops: LoadStop[] = [];
    const v2Stops = jsonList(l.stops);
    const times: string[] = [];
    if (admin && v2Stops.length)
      note(
        "kept_aside",
        "admin_stops",
        "an administrative load has no stops in v3; v2 had some",
        record,
        v2Id,
      );
    put(
      "load",
      {
        id,
        loadNumber: number,
        customerId: customer.id,
        kind: admin ? "administrative" : "freight",
        customerRef: line(l.customer_ref),
        commodity: line(l.commodity),
        weightLbs: weight !== null && weight >= 0 && weight <= 1_000_000 ? Math.round(weight) : null,
        miles: miles !== null && miles >= 0 && miles < 1e7 ? miles.toFixed(1) : null,
        milesSource: miles !== null && miles >= 0 && miles < 1e7 ? "entered" : null,
        // v2 never showed a load's notes to drivers; v3 shows them specialInstructions.
        notes: joined(str(l.notes), str(l.internal_notes)),
        tags: tagsOf(l.tags),
        ...(cancelled
          ? {
              cancelledAt: cancelEvent?.at ?? updatedAt,
              cancelledBy: me,
              cancelReason: wasTonu ? ("tonu" as const) : ("other" as const),
              cancelNote: reason ?? (wasTonu ? null : "Cancelled in v2, which kept no reason"),
            }
          : {}),
        createdBy: me,
        createdAt,
        updatedAt,
      },
      { table: "loads", id: v2Id },
    );
    const loadRow = rows.load.at(-1) as Rows["load"][number];
    const self: Load = { id, number, raw: l, stops, row: loadRow };
    loads.set(v2Id, self);
    for (const i of items) put("load_rate_item", i);
    linesOf.set(id, items);
    // v3 keeps the booked lines of every cancelled load, to reinstate it with.
    if (cancelled) for (const i of quoted.length ? quoted : items) put("load_booked_rate_item", { ...i });
    else if (quoted.length)
      note(
        "kept_aside",
        "quoted_rates",
        "v2 kept earlier quoted rates, and the load was not cancelled",
        record,
        v2Id,
      );
    attach(idsOf(l.blob_ids), "loadId", id);

    if (!admin) {
      for (const [n, { s, index }] of bySequence(v2Stops).entries()) {
        const site = facilityOf(str(s.facility_id) ?? `${v2Id}:${index}`, createdAt);
        const zone = zoneFor(s.timezone, site);
        const start = timeIn(s.scheduled_arrive, zone, record, v2Id);
        let end = start ? timeIn(s.scheduled_arrive_end, zone, record, v2Id) : null;
        if (end && start && end < start) {
          note(
            "check",
            "window",
            "a stop's window ended before it began; only the start is kept",
            record,
            v2Id,
          );
          end = null;
        }
        const type = s.stop_type === "delivery" ? "delivery" : "pickup";
        const fits =
          type === "pickup"
            ? ["pre_loaded", "live_load", "relay"]
            : ["live_unload", "drop_and_hook", "relay"];
        const stopId = idFor("load_stop", `${v2Id}:${index}`, createdAt);
        stops.push({ id: stopId, type, facility: site.id, index, zone });
        const service = str(s.service_type);
        if (service && !fits.includes(service))
          note("changed", "service_type", `${service} does not fit a ${type}; left empty`, record, v2Id);
        if (s.actual_arrive || s.actual_depart)
          times.push(
            `${site.name}: arrived ${str(s.actual_arrive) ?? "not recorded"}, left ${str(s.actual_depart) ?? "not recorded"} (${zone})`,
          );
        put("load_stop", {
          id: stopId,
          loadId: id,
          position: n + 1,
          type,
          serviceType: service && fits.includes(service) ? (service as "relay") : null,
          facilityId: site.id,
          timezone: zone,
          appointmentKind: !start ? "to_schedule" : end ? "fcfs" : "appointment",
          appointmentStart: start,
          appointmentEnd: end,
          notes: str(s.notes),
          createdAt,
          updatedAt,
        });
        attach(idsOf(s.blob_ids), "loadStopId", stopId);
      }
    }
    if (
      times.length &&
      !itsTrips.some((t) => !["cancelled", "planned", "assigned"].includes(t.status as string))
    ) {
      loadRow.notes = joined(
        loadRow.notes,
        `Times recorded in v2, which had no trip for this load:\n${times.join("\n")}`,
      );
      note(
        "check",
        "no_trip",
        "was run in v2 without a trip, so v3 shows no truck on it; its times are in the load's notes",
        record,
        v2Id,
      );
    } else if (["dispatched", "in_transit", "delivered"].includes(status) && !itsTrips.length) {
      note(
        "check",
        "no_trip",
        `was ${status} in v2 without a trip, so v3 shows no truck on it`,
        record,
        v2Id,
      );
    }
    const diverted = str(l.diverted_at);
    if (diverted || str(l.diversion_reason)) {
      loadRow.notes = joined(
        loadRow.notes,
        `Diverted in v2${diverted ? ` at ${diverted}` : ""}: ${[str(l.diversion_reason), str(l.diversion_notes)].filter(Boolean).join(", ")}`,
      );
    }
    if (status !== "invoiced" && status !== "settled") {
      if (total > 0 && (status === "delivered" || wasTonu || (admin && active)))
        unbilled.push({ label: record, customer: customer.name, amount: total / 100 });
      if (str(l.invoice_number))
        loadRow.notes = joined(loadRow.notes, `v2 invoice number: ${str(l.invoice_number)}`);
      continue;
    }
    if (total < 0) {
      note(
        "check",
        "negative_invoice",
        `was ${status} in v2 for a negative total (${money(total)}); v3 has no negative invoices, so the load is left open`,
        record,
        v2Id,
      );
      continue;
    }
    if (!items.length)
      note(
        "check",
        "empty_invoice",
        `was ${status} in v2 with no revenue lines; its invoice is for 0.00`,
        record,
        v2Id,
      );
    const invoiced = last(v2Id, "load.invoiced");
    // Not the day the load was last changed: that is often the day a whole
    // backlog was marked, a year after the work.
    const changedOn = dayIn(updatedAt, fleetZone);
    const leftOn = (s: Raw) => {
      const time = str(s.actual_depart) ?? str(s.actual_arrive);
      // Old v2 wrote these in UTC; later ones are the local time at the stop.
      const at = time && /(Z|[+-]\d\d:?\d\d)$/.test(time) ? when(time) : null;
      const zone = str(s.timezone);
      const on = at ? dayIn(at, zone && isTimeZone(zone) ? zone : fleetZone) : day(time?.slice(0, 10));
      // A day after v2 last touched the load is a mistyped one.
      return on && on <= changedOn ? [on] : [];
    };
    const ran = [
      v2Stops,
      ...itsTrips.map((t) => (["cancelled", "tonu"].includes(t.status as string) ? [] : jsonList(t.stops))),
    ].flat();
    const drops = ran.filter((s) => s.stop_type === "delivery").flatMap(leftOn);
    const left = (drops.length ? drops : ran.flatMap(leftOn)).sort().at(-1);
    const known = day(l.invoice_date) ?? (invoiced ? dayIn(invoiced.at, fleetZone) : null);
    const on = known ?? left ?? null;
    if (!known)
      note(
        "check",
        "invoice_date",
        `v2 kept no invoice date; the day the load was ${left ? "delivered" : "last changed"} is used`,
        record,
        v2Id,
      );
    const invoiceNumber = line(l.invoice_number);
    if (!invoiceNumber)
      note(
        "changed",
        "invoice_number",
        `v2 kept no invoice number; the invoice is V2-${number}`,
        record,
        v2Id,
      );
    const key = `${customer.id}|${(invoiceNumber ?? `V2-${number}|${v2Id}`).toLowerCase()}`;
    const bill = bills.get(key) ?? { loads: [], customer, number: invoiceNumber ?? `V2-${number}` };
    bill.loads.push({
      load: self,
      total,
      paid: status === "settled",
      on,
      known: known !== null,
      at: updatedAt,
    });
    bills.set(key, bill);
    billed += total;
    if (status === "invoiced") owed += total;
  }
  for (const names of loose.values()) {
    if (names.size > 1)
      note(
        "check",
        "similar_customers",
        `may be one customer: ${[...names].join("; ")}`,
        [...names][0] as string,
        null,
      );
  }

  // ---- invoices and what was paid ----
  const invoiceNumbers = new Set<string>();
  let invoicedV3 = 0;
  let owedV3 = 0;
  for (const bill of bills.values()) {
    let number = bill.number;
    for (let n = 2; invoiceNumbers.has(number.toLowerCase()); n++) number = `${bill.number}-${n}`;
    invoiceNumbers.add(number.toLowerCase());
    if (number !== bill.number)
      note(
        "changed",
        "duplicate_number",
        `is now ${number}: v2 had this number under several customer names (${bill.customer.name} here); if they are one customer, join them with --customer-map`,
        `invoice ${bill.number}`,
        null,
      );
    const first = bill.loads[0] as Bill["loads"][number];
    const total = bill.loads.reduce((s, l) => s + l.total, 0);
    const paid = bill.loads.reduce((s, l) => s + (l.paid ? l.total : 0), 0);
    const balance = total - paid;
    // A day v2 recorded for any of its loads goes before one worked out here.
    const dated = bill.loads.filter((l) => l.known);
    const days = (dated.length ? dated : bill.loads).map((l) => l.on ?? dayIn(l.at, fleetZone)).sort();
    const invoicedOn = days.at(-1) as string;
    if (dated.length && new Set(days).size > 1)
      note(
        "changed",
        "invoice_date",
        "its loads had different invoice dates in v2; the last is used",
        `invoice ${number}`,
        null,
      );
    const terms = o.termsDays ?? 0;
    const dueOn = new Date(Date.parse(`${invoicedOn}T00:00:00Z`) + terms * 24 * HOUR)
      .toISOString()
      .slice(0, 10);
    const at = first.load.raw;
    const createdAt = last(at.id as string, "load.invoiced")?.at ?? new Date(`${invoicedOn}T12:00:00Z`);
    const id = idFor("invoice", `${bill.customer.id}:${number.toLowerCase()}`, createdAt);
    const settledAt = (v2Load: Raw) => last(v2Load.id as string, "load.settled")?.at ?? null;
    const whenPaid = bill.loads
      .filter((l) => l.paid)
      .map((l) => ({
        at: settledAt(l.load.raw) ?? new Date(`${invoicedOn}T12:00:00Z`),
        known: settledAt(l.load.raw) !== null,
      }));
    const paidAt = whenPaid.length ? new Date(Math.max(...whenPaid.map((p) => p.at.getTime()))) : null;
    const paidDay = (d: Date) => [dayIn(d, fleetZone), invoicedOn].sort().at(-1) as string;
    const done = balance === 0;
    const closed = done ? (paidAt ?? createdAt) : null;
    put("invoice", {
      id,
      invoiceNumber: number,
      customerId: bill.customer.id,
      kind: bill.loads.length > 1 ? "summary" : "standard",
      invoicedOn,
      dueOn,
      paymentTermsDays: o.termsDays,
      billToName: bill.customer.name,
      total: money(total),
      balance: money(balance),
      notes: "Imported from OllieFMS v2.",
      ...(closed ? { paidOn: paidDay(closed), paidAt: closed, paidBy: me } : {}),
      documentsWaivedReason: "Invoiced in OllieFMS v2",
      createdBy: me,
      createdAt,
      updatedAt: createdAt,
    });
    invoicedV3 += total;
    owedV3 += balance;
    let position = 0;
    for (const [n, l] of bill.loads.entries()) {
      rows.invoice_load.push({ invoiceId: id, loadId: l.load.id, position: n + 1 });
      l.load.row.invoiceId = id;
      for (const item of linesOf.get(l.load.id) ?? []) {
        position += 1;
        put("invoice_line", {
          id: idFor("invoice_line", item.id, createdAt),
          invoiceId: id,
          loadId: l.load.id,
          rateItemId: item.id,
          position,
          type: item.type,
          description: item.description ?? null,
          amount: item.amount,
        });
      }
    }
    if (paid > 0 && paidAt) {
      if (whenPaid.some((p) => !p.known))
        note(
          "check",
          "paid_date",
          "v2 kept no day it was paid; the invoice's own day is used",
          `invoice ${number}`,
          at.id as string,
        );
      const paymentId = idFor("payment", id, paidAt);
      put("payment", {
        id: paymentId,
        customerId: bill.customer.id,
        method: "other",
        receivedOn: paidDay(paidAt),
        amount: money(paid),
        notes: "Imported from OllieFMS v2, which kept that the load was paid and not how.",
        createdBy: me,
        createdAt: paidAt,
        updatedAt: paidAt,
      });
      put("payment_application", {
        id: idFor("payment_application", id, paidAt),
        paymentId,
        invoiceId: id,
        amount: money(paid),
        appliedOn: paidDay(paidAt),
        createdBy: me,
        createdAt: paidAt,
      });
    }
  }

  // ---- trips ----
  const tripIds = new Map<string, string>();
  const tripNumbers = new Set<string>();
  type Settled = {
    tripId: string;
    number: string;
    amount: number;
    on: string;
    from: string;
    to: string;
    detail: Raw;
  };
  const statements = new Map<string, { driver: Driver; ref: string; lines: Settled[] }>();
  type Closed = {
    driver: Driver;
    on: string;
    description: string;
    tripId?: string;
    expenseId?: string;
    amount: number;
  };
  const closing: Closed[] = [];
  const today = dayIn(o.now, fleetZone);
  const farAhead = dayIn(new Date(o.now.getTime() + 31 * 24 * HOUR), fleetZone);
  let settledV2 = 0;
  // Whether v3 still owes an item of that day; every such item is counted.
  const stillOwed = (on: string) =>
    o.payFrom === "all" || (o.payFrom !== "none" && o.payFrom !== null && on >= o.payFrom);
  for (const t of v2.tables.trips) tripIds.set(t.id as string, idOf("trips", t));

  // Which load stop each trip stop carries. In v3 a load stop is on one live
  // trip, so the exact matches of every trip go first, the stops the truck
  // left before the rest. What is left over was moved in v2 on the trip alone
  // (a diversion): it takes a load stop of its type that no trip carries, and
  // the load stop moves with it.
  const carried = new Map<string, LoadStop>();
  const taken = new Set<string>();
  const freightStops = v2.tables.trips.flatMap((t) => {
    const load = loads.get(str(t.load_id) ?? "");
    const live = t.status !== "cancelled" && t.status !== "tonu";
    if (!load) return [];
    return bySequence(jsonList(t.stops)).flatMap(({ s, index }) =>
      s.stop_type === "pickup" || s.stop_type === "delivery" ? [{ t, load, live, s, index }] : [],
    );
  });
  const siteOfStop = (s: Raw, t: Raw) => {
    const facility = str(s.facility_id);
    return facility ? facilityOf(facility, created(t)) : null;
  };
  const placeNames = new Map([...sites.values()].map((x) => [x.id, x.name]));
  const carry = (f: (typeof freightStops)[number], exact: boolean) => {
    const key = `${f.t.id}:${f.index}`;
    if (carried.has(key)) return;
    const at = siteOfStop(f.s, f.t);
    const mine = (x: LoadStop) => (f.live ? x.id : `${f.t.id}|${x.id}`);
    const fits = (x: LoadStop) =>
      x.type === f.s.stop_type && !taken.has(mine(x)) && (!exact || !at || x.facility === at.id);
    const planned = num(f.s.load_stop_index);
    const target = f.load.stops.find((x) => x.index === planned && fits(x)) ?? f.load.stops.find(fits);
    if (!target) return;
    taken.add(mine(target));
    carried.set(key, target);
    if (exact || !at || at.id === target.facility) return;
    const row = rows.load_stop.find((x) => x.id === target.id) as Rows["load_stop"][number];
    const zone = zoneFor(f.s.timezone, at);
    const record = `load ${f.load.number}`;
    const start = timeIn(f.s.scheduled_arrive, zone, record, f.load.raw.id as string);
    const end = start ? timeIn(f.s.scheduled_arrive_end, zone, record, f.load.raw.id as string) : null;
    const from = placeNames.get(target.facility) ?? "another place";
    Object.assign(row, {
      facilityId: at.id,
      timezone: zone,
      appointmentStart: start,
      appointmentEnd: end && start && end >= start ? end : null,
      appointmentKind: !start ? "to_schedule" : end && end >= start ? "fcfs" : "appointment",
    });
    target.facility = at.id;
    target.zone = zone;
    f.load.row.notes = joined(
      f.load.row.notes,
      `The ${target.type} was planned at ${from}; in v2 the trip went to ${at.name}.`,
    );
    note(
      "changed",
      "moved_stop",
      `its ${target.type} is now at ${at.name}, where the trip went; the load in v2 still said ${from}`,
      record,
      f.load.raw.id as string,
    );
  };
  const wentFirst = [...freightStops].sort(
    (a, b) => Number(!!b.s.actual_depart) - Number(!!a.s.actual_depart),
  );
  for (const f of wentFirst) carry(f, true);
  for (const f of wentFirst) if (f.live) carry(f, false);

  for (const t of v2.tables.trips) {
    const { createdAt, updatedAt } = stamps(t);
    const v2Id = t.id as string;
    const id = tripIds.get(v2Id) as string;
    const given = line(t.trip_number) ?? `V2-${v2Id.slice(0, 8)}`;
    let number = given;
    for (let n = 2; tripNumbers.has(number.toLowerCase()); n++) number = `${given}-${n}`;
    tripNumbers.add(number.toLowerCase());
    const record = `trip ${number}`;
    if (number !== given)
      note(
        "changed",
        "duplicate_number",
        `is now ${number}: two trips had one number`,
        `trip ${given}`,
        v2Id,
      );
    const status = str(t.status) ?? "planned";
    const load = loads.get(str(t.load_id) ?? "");
    const onDriver = str(t.driver_id);
    const onTruck = str(t.truck_id);
    const driver = onDriver ? driverOf(onDriver, createdAt) : null;
    const settlementRef = line(t.settlement_ref);
    const internal: Array<string | null> = [str(t.internal_notes)];

    // Stops.
    type Leg = { row: Rows["trip_stop"][number]; service: boolean; pickup: boolean; free: number | null };
    const legs: Leg[] = [];
    const early = !["in_transit", "delivered", "completed"].includes(status);
    for (const { s, index } of bySequence(jsonList(t.stops))) {
      const type = str(s.stop_type) ?? "waypoint";
      const facility = str(s.facility_id);
      const freight = type === "pickup" || type === "delivery";
      const at = facility ? facilityOf(facility, createdAt) : null;
      const target = freight ? carried.get(`${v2Id}:${index}`) : undefined;
      const site = target ? null : (at ?? namedSite(line(s.name), str(s.address), createdAt));
      const zone = target
        ? zoneFor(s.timezone, { id: "", name: "", zone: target.zone })
        : zoneFor(s.timezone, site);
      let arrival = timeIn(s.actual_arrive, zone, record, v2Id);
      let departure = timeIn(s.actual_depart, zone, record, v2Id);
      if (departure && !arrival) {
        arrival = departure;
        note(
          "changed",
          "stop_times",
          "a stop had a departure and no arrival; the arrival is set to the departure",
          record,
          v2Id,
        );
      } else if (arrival && departure && departure < arrival) {
        departure = arrival;
        note(
          "check",
          "stop_times",
          "a stop's departure was before its arrival; it is set to the arrival",
          record,
          v2Id,
        );
      }
      if (!target && !site) {
        internal.push(
          `v2 stop with no place (${type}): arrived ${str(s.actual_arrive) ?? "not recorded"}, left ${str(s.actual_depart) ?? "not recorded"}${str(s.notes) ? `; ${str(s.notes)}` : ""}`,
        );
        note(
          "check",
          "stop_place",
          `a ${type} stop had no facility, name or address; it is in the trip's internal notes`,
          record,
          v2Id,
        );
        continue;
      }
      const start = target ? null : timeIn(s.scheduled_arrive, zone, record, v2Id);
      const end = start ? timeIn(s.scheduled_arrive_end, zone, record, v2Id) : null;
      const own = OWN_KINDS.includes(type) ? type : type === "origin" ? "waypoint" : "relay";
      if (!target && freight)
        note(
          "changed",
          "freight_stop",
          `a ${type} matched none of its load's stops; it is a relay stop labelled ${type}`,
          record,
          v2Id,
        );
      const label = target
        ? null
        : freight
          ? type === "pickup"
            ? "Pickup"
            : "Delivery"
          : type === "origin"
            ? "Origin"
            : null;
      const name = line(s.name);
      legs.push({
        service: SERVICE_KINDS.includes(type),
        pickup: !!target && type === "pickup",
        free: num(s.detention_free_minutes),
        row: {
          id: idFor("trip_stop", `${v2Id}:${index}`, createdAt),
          tripId: id,
          position: legs.length + 1,
          loadStopId: target?.id ?? null,
          kind: target ? null : (own as "relay"),
          facilityId: site?.id ?? null,
          timezone: site ? zone : null,
          appointmentStart: start,
          appointmentEnd: end && start && end >= start ? end : null,
          label: label && name && site && name !== site.name ? `${label}: ${name}` : label,
          notes: str(s.notes),
          actualArrival: arrival,
          actualDeparture: departure,
          arrivalSource: arrival ? "manual" : null,
          departureSource: departure ? "manual" : null,
          createdAt,
          updatedAt,
        },
      });
    }
    for (const l of legs) put("trip_stop", l.row);

    // Where the trip got to. v3 works its status out from these times.
    const isCancelled = status === "cancelled" || status === "tonu";
    const departures = legs.map((l) => l.row.actualDeparture).filter((d): d is Date => !!d);
    const pickup = legs.find((l) => l.pickup) ?? legs[0];
    const lastLeft = departures.length ? new Date(Math.max(...departures.map((d) => d.getTime()))) : null;
    const allLeft = legs.length > 0 && departures.length === legs.length;
    const delivered = status === "delivered" || status === "completed";
    const deliveredAt = delivered
      ? ((allLeft ? lastLeft : null) ?? last(v2Id, "trip.delivered")?.at ?? lastLeft ?? updatedAt)
      : null;
    let startedAt = early
      ? null
      : (pickup?.row.actualDeparture ?? last(v2Id, "trip.in_transit")?.at ?? deliveredAt ?? updatedAt);
    if (startedAt && deliveredAt && startedAt > deliveredAt) startedAt = deliveredAt;
    const sent = last(v2Id, "trip.dispatched")?.at ?? null;
    const pulled = last(v2Id, "trip.undispatched")?.at ?? null;
    let dispatchedAt: Date | null = null;
    if (["dispatched", "in_transit", "delivered", "completed", "tonu"].includes(status)) {
      const arrivals = legs.map((l) => l.row.actualArrival).filter((d): d is Date => !!d);
      const earliest = [startedAt, ...arrivals]
        .filter((d): d is Date => !!d)
        .sort((a, b) => a.getTime() - b.getTime())[0];
      dispatchedAt = sent ?? createdAt;
      if (earliest && earliest < dispatchedAt) dispatchedAt = earliest;
    } else if (status === "cancelled" && sent && !(pulled && pulled > sent)) dispatchedAt = sent;
    if (delivered && !allLeft)
      note("check", "stop_times", `was ${status} in v2 with stops missing their times`, record, v2Id);
    if (dispatchedAt && !isCancelled && (!driver || !onTruck))
      note("check", "crew", `was ${status} in v2 without a ${driver ? "truck" : DRIVER_KIND}`, record, v2Id);
    // v3 bills a load once its deliveries have been left, so a delivered trip's
    // deliveries need that time even where v2 has none.
    const filled = new Set<string>();
    if (delivered && deliveredAt) {
      for (const l of legs) {
        if (!l.row.loadStopId || l.pickup || l.row.actualDeparture) continue;
        // No longer than an instant: v3 would pay detention for a guessed wait.
        const left = l.row.actualArrival ?? deliveredAt;
        Object.assign(l.row, {
          actualArrival: l.row.actualArrival ?? left,
          arrivalSource: "manual",
          actualDeparture: left,
          departureSource: "manual",
        });
        filled.add(l.row.id);
      }
      if (filled.size)
        note(
          "check",
          "delivery_time",
          "a delivery had no departure time; its arrival is used, or else the time v2 marked the trip delivered",
          record,
          v2Id,
        );
    }
    const ended = last(v2Id, status === "tonu" ? "trip.tonu" : "trip.cancelled");
    const cancelReason = str(ended?.payload?.reason) ?? (load ? str(load.raw.cancellation_reason) : null);

    const own = ratesOf(t);
    // v2 let one stop set its own free time; v3 sets it for the whole trip.
    const frees = [
      ...new Set(legs.filter((l) => l.row.actualDeparture && l.free !== null).map((l) => l.free as number)),
    ];
    const waited = legs.filter((l) => l.row.actualDeparture);
    if (frees.length === 1 && waited.every((l) => l.free === frees[0]) && own.freeDwellMinutes === null)
      own.freeDwellMinutes = minutes(frees[0]);
    const miles = (v: unknown) => {
      const n = num(v);
      return n !== null && n >= 0 && n < 1e7 ? n.toFixed(1) : null;
    };
    const loadedMiles = miles(t.loaded_miles);
    const deadheadMiles = miles(t.deadhead_miles);
    const trailers = idsOf(t.trailer_ids);
    if (trailers.length > 3)
      note(
        "check",
        "trailers",
        "pulled more than three trailers in v2; the first three are kept",
        record,
        v2Id,
      );
    if (isCancelled && cancelReason) internal.push(`Cancelled in v2: ${cancelReason}`);
    if (settlementRef && !driver) {
      internal.push(`v2 settlement reference: ${settlementRef}`);
      note(
        "check",
        "settled_no_driver",
        `was settled in v2 (${settlementRef}) with no driver, so it is on no statement`,
        record,
        v2Id,
      );
    }
    const truckId = onTruck ? assetOf("truck", onTruck, createdAt) : null;
    const tripTrailers = trailers.slice(0, 3).map((x) => assetOf("trailer", x, createdAt));
    const hitched = rows.trailer_hitch.filter((h) => h.truckId === truckId).map((h) => h.trailerId);
    put(
      "trip",
      {
        id,
        tripNumber: number,
        truckId,
        // As migration 0094 has it for the trips of a v3 server.
        trailersFollowTruck:
          truckId !== null && !dispatchedAt && !isCancelled && hitched.join() === tripTrailers.join(),
        driverId: driver?.id ?? null,
        loadedMiles,
        deadheadMiles,
        loadedMilesSource: loadedMiles === null ? null : "entered",
        deadheadMilesSource: deadheadMiles === null ? null : "entered",
        notes: str(t.notes),
        internalNotes: joined(...internal),
        ...own,
        crewSince: dispatchedAt ?? createdAt,
        dispatchedAt,
        dispatchedBy: dispatchedAt ? me : null,
        startedAt,
        deliveredAt,
        ...(status === "completed"
          ? { completedAt: last(v2Id, "trip_completed")?.at ?? deliveredAt, completedBy: me }
          : {}),
        ...(isCancelled
          ? {
              cancelledAt: ended?.at ?? updatedAt,
              cancelledBy: me,
              cancelReason: status === "tonu" ? ("tonu" as const) : ("other" as const),
              // The driver sees this note; the reason v2 kept was the office's.
              cancelNote: status === "tonu" ? null : "Cancelled in OllieFMS v2",
            }
          : {}),
        createdBy: me,
        createdAt,
        updatedAt,
      },
      { table: "trips", id: v2Id },
    );
    for (const [position, trailerId] of tripTrailers.entries())
      rows.trip_trailer.push({ tripId: id, trailerId, position });
    const previous = tripIds.get(str(t.previous_trip_id) ?? "");
    if (previous && previous !== id) previousTrips.push({ id, previousTripId: previous });
    attach(idsOf(t.blob_ids), "tripId", id);

    const floor = driver?.terminal ? terminalRates.get(driver.terminal) : undefined;
    if (dispatchedAt && driver) {
      const snapshot: Record<string, unknown> = {};
      const sources: Record<string, string | null> = {};
      for (const f of RATE_FIELDS) {
        snapshot[f] = driver.rates[f] ?? floor?.[f] ?? null;
        sources[f] = driver.rates[f] !== null ? DRIVER_KIND : floor && floor[f] !== null ? "terminal" : null;
      }
      if (floor && priced)
        Object.assign(snapshot, { lateGraceMinutes: 1440, tonuPay: "0" }) &&
          Object.assign(sources, { lateGraceMinutes: "terminal", tonuPay: "terminal" });
      rows.trip_pay_snapshot.push({
        tripId: id,
        driverId: driver.id,
        ...(snapshot as Partial<Rates>),
        sources,
        takenAt: dispatchedAt,
      });
    }

    // Driver pay: v2's own figures, never worked out again.
    if (!driver) continue;
    const endedOn = (() => {
      const at = isCancelled ? (ended?.at ?? updatedAt) : (deliveredAt ?? updatedAt);
      return dayIn(at, driver.zone);
    })();
    const frozen = jsonObject(t.driver_pay_snapshot);
    if (settlementRef) {
      const amount = num(frozen?.total_pay);
      if (amount === null)
        note(
          "check",
          "settled_no_amount",
          `was settled in v2 (${settlementRef}) without its pay being kept; its line is 0.00`,
          record,
          v2Id,
        );
      const c = cents(amount ?? 0);
      settledV2 += c;
      const from = day(t.pay_period_start) ?? endedOn;
      let to = day(t.pay_period_end) ?? endedOn;
      // v3 starts no statement before a driver's last one has ended, so a
      // mistyped year would stop their pay.
      if (to > farAhead) {
        note("check", "period_end", `its pay period ended ${to} in v2; ${endedOn} is used`, record, v2Id);
        to = endedOn;
      }
      const key = `${driver.id}|${settlementRef.toLowerCase()}`;
      const s = statements.get(key) ?? { driver, ref: settlementRef, lines: [] };
      s.lines.push({
        tripId: id,
        number,
        amount: c,
        on: endedOn,
        from: from <= to ? from : to,
        to,
        detail: { source: "olliefms-v2", ...frozen },
      });
      statements.set(key, s);
      continue;
    }
    // A delivered trip is owed as much as a completed one: v2 left many there.
    if (!delivered && !(isCancelled && dispatchedAt)) continue;
    // As v2 worked it out (src/models/pay.rs): kept to compare with v3's.
    const rateNow = (f: (typeof RATE_FIELDS)[number], column: string) =>
      Number(num(t[column]) ?? driver.rates[f] ?? floor?.[f] ?? 0);
    const free = rateNow("freeDwellMinutes", "free_dwell_minutes");
    const wait = legs.reduce((sum, l) => {
      if (!l.row.actualArrival || !l.row.actualDeparture || filled.has(l.row.id)) return sum;
      const dwell = Math.floor((l.row.actualDeparture.getTime() - l.row.actualArrival.getTime()) / 60_000);
      return sum + Math.max(0, dwell - (l.free ?? free));
    }, 0);
    const extra = Math.max(0, legs.filter((l) => l.service).length - 2);
    const parts = {
      loaded: cents((num(t.loaded_miles) ?? 0) * rateNow("loadedRatePerMile", "loaded_rate_per_mile")),
      deadhead: cents(
        (num(t.deadhead_miles) ?? 0) * rateNow("deadheadRatePerMile", "deadhead_rate_per_mile"),
      ),
      extraStops: cents(extra * rateNow("extraStopFee", "extra_stop_fee")),
      detention: cents((wait / 60) * rateNow("detentionRatePerHour", "detention_rate_per_hour")),
    };
    const total = parts.loaded + parts.deadhead + parts.extraStops + parts.detention;
    const pay: V2Pay = {
      tripId: id,
      tripNumber: number,
      driverId: driver.id,
      total: total / 100,
      loaded: parts.loaded / 100,
      deadhead: parts.deadhead / 100,
      extraStops: parts.extraStops / 100,
      detention: parts.detention / 100,
    };
    if (status === "cancelled" && total === 0) {
      // Nothing to pay: from --pay-from on, v3 works that out itself.
      if (stillOwed(endedOn)) {
        v2Pay.push(pay);
        continue;
      }
      closing.push({
        driver,
        on: endedOn,
        description: `Trip ${number} (cancelled in OllieFMS v2, no pay)`,
        tripId: id,
        amount: 0,
      });
      continue;
    }
    unsettled.push({
      label: isCancelled ? `${record} (${status})` : record,
      driver: driver.name,
      on: endedOn,
      amount: total / 100,
    });
    if (stillOwed(endedOn)) v2Pay.push(pay);
    else
      closing.push({
        driver,
        on: endedOn,
        description: `Trip ${number} (paid before OllieFMS v3)`,
        tripId: id,
        amount: total / 100,
      });
  }

  // ---- maintenance, then expenses, which name it ----
  const maintenanceIds = new Map<string, string>();
  const expenseOfJob = new Map<string, string>();
  for (const m of v2.tables.maintenance) {
    const { createdAt, updatedAt } = stamps(m);
    const v2Id = m.id as string;
    const id = idOf("maintenance", m);
    maintenanceIds.set(v2Id, id);
    const unit = str(m.equipment_id) ?? v2Id;
    const isTruck = m.equipment_type !== "trailer";
    const asset = assetOf(isTruck ? "truck" : "trailer", unit, createdAt);
    const on = day(m.service_date);
    const what = str(m.description) ?? "Service";
    if (!on)
      note(
        "check",
        "date",
        `its service date ${str(m.service_date) ?? "(none)"} could not be read; the day it was entered is used`,
        `maintenance ${what}`,
        v2Id,
      );
    const doneOn = on ?? dayIn(createdAt, fleetZone);
    const category = MAINTENANCE_CATEGORY[m.category as string] ?? (m.category as string);
    const odometer = num(m.odometer);
    const reading =
      odometer !== null && odometer >= 0 && odometer <= 2_147_483_647 ? Math.round(odometer) : null;
    put(
      "maintenance_record",
      {
        id,
        truckId: isTruck ? asset : null,
        trailerId: isTruck ? null : asset,
        category: (KNOWN_MAINTENANCE.includes(category) ? category : "other") as "other",
        description: what,
        vendor: line(m.vendor),
        workOrderRef: line(m.invoice_ref),
        odometer: reading,
        odometerReadOn: reading === null ? null : doneOn,
        completedOn: doneOn,
        completedBy: me,
        createdBy: me,
        createdAt,
        updatedAt,
      },
      { table: "maintenance", id: v2Id },
    );
    attach(idsOf(m.blob_ids), "maintenanceId", id);
    const linked = str(m.expense_id);
    const cost = num(m.cost);
    if (linked && v2.tables.expenses.some((e) => e.id === linked)) expenseOfJob.set(linked, v2Id);
    else if (cost !== null && cost > 0 && !v2.tables.expenses.some((e) => e.maintenance_id === v2Id)) {
      // v3 keeps what a job cost as an expense. Company money, approved in
      // full, so no driver is paid or charged for it.
      const amount = money(cents(cost));
      put("expense", {
        id: idFor("maintenance_cost", v2Id, createdAt),
        category: "repair",
        amount,
        approvedAmount: amount,
        incurredOn: doneOn,
        vendor: line(m.vendor),
        notes: `Cost of: ${what}`,
        paidBy: "company",
        chargeTo: "fleet",
        truckId: isTruck ? asset : null,
        trailerId: isTruck ? null : asset,
        maintenanceId: id,
        decision: "approved",
        reviewedAt: updatedAt,
        reviewedBy: me,
        reviewNote: "Cost kept on the maintenance record in OllieFMS v2",
        submittedBy: me,
        createdAt,
        updatedAt,
      });
    }
  }
  const person = (marker: string | null): PersonRef => {
    const m = /^(driver|fleet_user|dispatcher):(.+)$/.exec(marker ?? "");
    if (m?.[1] === DRIVER_KIND) return { kind: DRIVER_KIND, id: m[2] as string };
    return m ? { kind: "fleet_user", id: m[2] as string } : { kind: "importer", id: "importer" };
  };
  let approvedV2 = 0;
  for (const e of v2.tables.expenses) {
    const { createdAt, updatedAt } = stamps(e);
    const v2Id = e.id as string;
    const reviewed = e.status === "reviewed" || e.status === "settled";
    const who = str(e.driver_id);
    const driver = who ? driverOf(who, createdAt) : null;
    const vendor = line(e.vendor) ?? line(e.suggested_vendor);
    const v2Category = str(e.category) ?? "other";
    const amount = cents(num(e.amount) ?? (reviewed ? 0 : (num(e.suggested_amount) ?? 0)));
    const on = day(e.expense_date) ?? day(e.suggested_date);
    const record = `${v2Category} expense${vendor ? `, ${vendor}` : ""}, ${on ?? dayIn(createdAt, fleetZone)}`;
    const trip = tripIds.get(str(e.trip_id) ?? "");
    const papers = idsOf(e.blob_ids);
    if (amount <= 0) {
      note(
        "check",
        "expense_no_amount",
        `has no amount in v2, so it is not an expense in v3${papers.length ? "; its receipt is a document" : ""}: enter it if it is owed`,
        record,
        v2Id,
      );
      for (const [field, target] of [
        ["tripId", trip],
        ["driverId", driver?.id],
      ] as const)
        if (target) attach(papers, field, target);
      continue;
    }
    if (!on) note("check", "date", "has no date in v2; the day it was entered is used", record, v2Id);
    const byDriver = str(e.submitted_by)?.startsWith("driver:") ?? false;
    const paidBy =
      e.payment_method === "personal"
        ? DRIVER_KIND
        : e.payment_method === "company"
          ? "company"
          : byDriver && !e.suggested_card_last4
            ? DRIVER_KIND
            : "company";
    if (!e.payment_method && !reviewed)
      note(
        "check",
        "payer",
        `v2 did not say who paid; taken as ${paidBy === DRIVER_KIND ? "the driver" : "the company"} until it is reviewed`,
        record,
        v2Id,
      );
    const approved = reviewed ? Math.min(amount, Math.max(0, cents(num(e.approved_amount) ?? 0))) : 0;
    approvedV2 += approved;
    const category = EXPENSE_CATEGORY[v2Category] ?? v2Category;
    const id = idOf("expenses", e);
    const unit = str(e.equipment_id);
    const asset =
      unit && e.equipment_type
        ? assetOf(e.equipment_type === "trailer" ? "trailer" : "truck", unit, createdAt)
        : null;
    const reviewer = str(e.reviewed_by);
    const job = maintenanceIds.get(str(e.maintenance_id) ?? expenseOfJob.get(v2Id) ?? "");
    const incurredOn = on ?? dayIn(createdAt, fleetZone);
    put(
      "expense",
      {
        id,
        category: (KNOWN_EXPENSE.includes(category) ? category : "other") as "other",
        amount: money(amount),
        incurredOn,
        vendor,
        paidBy,
        paymentRef: line(e.suggested_card_last4),
        chargeTo: "fleet",
        driverId: driver?.id ?? null,
        truckId: e.equipment_type === "truck" ? asset : null,
        trailerId: e.equipment_type === "trailer" ? asset : null,
        tripId: trip ?? null,
        maintenanceId: job ?? null,
        ...(reviewed
          ? {
              decision: approved > 0 ? ("approved" as const) : ("rejected" as const),
              approvedAmount: approved > 0 ? money(approved) : null,
              reviewedAt: when(e.reviewed_at) ?? updatedAt,
              reviewedBy: o.principalOf(
                reviewer ? { kind: "fleet_user", id: reviewer } : { kind: "importer", id: "importer" },
              ),
              reviewNote: str(e.review_note),
              documentsWaivedReason: papers.length ? null : "Reviewed in OllieFMS v2",
            }
          : {}),
        submittedBy: o.principalOf(person(str(e.submitted_by))),
        createdAt,
        updatedAt,
      },
      { table: "expenses", id: v2Id },
    );
    attach(papers, "expenseId", id);
    if (!reviewed || !driver) continue;
    // What v3 would pay back, or take from pay (payEffectOf).
    const effect = paidBy === DRIVER_KIND ? approved : approved - amount;
    if (effect === 0) continue;
    unsettled.push({ label: record, driver: driver.name, on: incurredOn, amount: effect / 100 });
    if (!stillOwed(incurredOn))
      closing.push({
        driver,
        on: incurredOn,
        description: `${record} (settled before OllieFMS v3)`,
        expenseId: id,
        amount: effect / 100,
      });
  }

  // ---- driver statements ----
  const numbers = new Set<string>();
  let settledV3 = 0;
  const statement = (
    driver: Driver,
    wanted: string,
    lines: Array<{
      on: string;
      description: string;
      amount: number;
      tripId?: string;
      expenseId?: string;
      detail: Raw;
      from: string;
      to: string;
    }>,
    notes: string,
  ) => {
    let number = wanted;
    if (numbers.has(number.toLowerCase())) number = `${wanted} (${driver.name})`;
    for (let n = 2; numbers.has(number.toLowerCase()); n++) number = `${wanted} (${driver.name} ${n})`;
    numbers.add(number.toLowerCase());
    const start = lines.map((l) => l.from).sort()[0] as string;
    const end = lines
      .map((l) => l.to)
      .sort()
      .at(-1) as string;
    const at = new Date(`${end}T12:00:00Z`);
    const id = idFor("settlement", `${driver.id}:${wanted.toLowerCase()}`, at);
    const total = lines.reduce((s, l) => s + l.amount, 0);
    settledV3 += total;
    put("settlement", {
      id,
      driverId: driver.id,
      periodStart: start,
      periodEnd: end,
      payDate: end,
      settlementNumber: number,
      internalNotes: notes,
      approvedAt: at,
      approvedBy: me,
      earnings: money(total),
      deductions: "0.00",
      netPay: money(total),
      carriedOut: "0.00",
      paidOn: end,
      paidMethod: "other",
      paidReference: wanted,
      paidAt: at,
      paidBy: me,
      createdBy: me,
      createdAt: at,
      updatedAt: at,
    });
    for (const [i, l] of lines.sort((a, b) => a.on.localeCompare(b.on)).entries()) {
      put("settlement_line", {
        id: idFor("settlement_line", l.tripId ?? (l.expenseId as string), at),
        settlementId: id,
        position: i + 1,
        kind: l.tripId ? "trip_pay" : "reimbursement",
        driverId: driver.id,
        occurredOn: l.on,
        description: l.description,
        amount: money(l.amount),
        tripId: l.tripId ?? null,
        expenseId: l.expenseId ?? null,
        detail: l.detail,
      });
    }
    return number;
  };
  for (const s of statements.values()) {
    const number = statement(
      s.driver,
      s.ref,
      s.lines.map((l) => ({ ...l, description: `Trip ${l.number}` })),
      "Imported from OllieFMS v2 with the pay as it was settled there. v2 kept no payment date; the period's last day is used.",
    );
    if (number !== s.ref)
      note(
        "changed",
        "duplicate_number",
        `is ${number}: v2 used one reference for several drivers`,
        `statement ${s.ref}`,
        null,
      );
  }
  const byDriver = new Map<string, Closed[]>();
  for (const c of closing) byDriver.set(c.driver.id, [...(byDriver.get(c.driver.id) ?? []), c]);
  for (const items of byDriver.values()) {
    const { driver } = items[0] as Closed;
    statement(
      driver,
      `V2-CLOSING ${driver.name}`,
      items.map((c) => ({
        ...c,
        amount: 0,
        detail: { source: "olliefms-v2", v2Amount: c.amount },
        from: c.on < today ? c.on : today,
        to: c.on < today ? c.on : today,
      })),
      "Made by the import from OllieFMS v2. Lists what the company says was settled outside OllieFMS, at 0.00, so v3 does not pay it again. v2 does not hold when or how it was paid: the date on this statement is only the last day it lists.",
    );
  }

  // ---- documents ----
  const missing = { count: 0 };
  for (const b of v2.tables.blobs) {
    const { createdAt, updatedAt } = stamps(b);
    const v2Id = b.id as string;
    const sha = str(b.checksum)?.toLowerCase() ?? "";
    const name = line(b.name) ?? "document";
    const file = o.files.get(sha) ?? "missing";
    if (typeof file === "string") {
      missing.count += 1;
      note(
        "check",
        file === "missing" ? "file_missing" : "file_type",
        `${LEFT_OUT[file]}; it was not imported${file === "missing" ? "" : ` (${sha})`}`,
        name,
        v2Id,
      );
      continue;
    }
    const tags = tagsOf(b.tags);
    const links = [...(attached.get(v2Id) ?? [])];
    for (const tag of tags) {
      const [kind, ref] = [tag.slice(0, tag.indexOf(":")), tag.slice(tag.indexOf(":") + 1)];
      if (kind === "trip" && tripIds.has(ref))
        links.push({ field: "tripId", id: tripIds.get(ref) as string });
      if (kind === "load" && loads.has(ref)) links.push({ field: "loadId", id: (loads.get(ref) as Load).id });
    }
    let type = documentType(name, tags);
    const id = idOf("blobs", b);
    const uploader = str(b.uploaded_by);
    const kept = tags.filter((t) => !/^(trip|load|doctype|source):/.test(t));
    const reachesDriver = links.some((l) =>
      ["tripId", "loadId", "loadStopId", "expenseId", "truckId"].includes(l.field),
    );
    const hidden =
      b.visibility !== DRIVER_KIND &&
      !uploader?.startsWith("driver:") &&
      !(uploader && drivers.has(uploader)) &&
      reachesDriver &&
      !["rate_confirmation", "invoice_backup"].includes(type);
    if (hidden && DRIVER_PAPERS.has(type)) {
      note(
        "changed",
        "shown_document",
        `was private in v2; as a ${type.toUpperCase()} the trip's driver can open it in v3`,
        name,
        v2Id,
      );
    } else if (hidden) {
      const was = type.replaceAll("_", " ");
      note(
        "changed",
        "private_document",
        `was private in v2 and v3 would show a document of type ${was} to the driver or the truck's tablet; it is typed invoice backup, which they cannot open`,
        name,
        v2Id,
      );
      type = "invoice_backup";
      kept.push("private in v2", ...(was === "other" ? [] : [was]));
    }
    for (const l of links.filter((x) => x.field === "facility")) {
      kept.push(`facility: ${l.name?.toLowerCase()}`);
      note(
        "changed",
        "facility_document",
        "documents cannot be linked to a facility in v3; the facility's name is a tag on it",
        name,
        v2Id,
      );
    }
    blobs.set(file.sha256, file);
    if (file.fromText)
      note(
        "changed",
        "text_file",
        "was a text file; it is now a PDF, with the original attached inside it",
        name,
        v2Id,
      );
    if ((file.unshown ?? 0) > 0.1)
      note(
        "check",
        "text_letters",
        "is a text file partly in letters its PDF shows as ?; the original attached inside it has them",
        name,
        v2Id,
      );
    put(
      "document",
      {
        id,
        type: type as "other",
        title: name,
        tags: [...new Set(kept)],
        uploadedBy: o.principalOf(
          !uploader
            ? { kind: "importer", id: "importer" }
            : uploader.includes(":")
              ? person(uploader)
              : { kind: drivers.has(uploader) ? DRIVER_KIND : "fleet_user", id: uploader },
        ),
        createdAt,
        updatedAt,
      },
      { table: "blobs", id: v2Id },
    );
    put("document_page", {
      id: idFor("document_page", v2Id, createdAt),
      documentId: id,
      position: 1,
      sha256: file.sha256,
      filename: file.fromText ? `${name}.pdf` : name,
      createdAt,
    });
    const once = new Set<string>();
    for (const l of links) {
      if (l.field === "facility" || once.has(l.id)) continue;
      once.add(l.id);
      put("document_link", {
        id: idFor("document_link", `${v2Id}:${l.id}`, createdAt),
        documentId: id,
        [l.field]: l.id,
        createdAt,
      });
    }
  }

  const totals: Money[] = [
    { label: "Invoiced to customers", v2: billed / 100, v3: invoicedV3 / 100 },
    { label: "Still owed by customers", v2: owed / 100, v3: owedV3 / 100 },
    {
      label: "Revenue on all loads",
      v2: revenue / 100,
      v3: rows.load_rate_item.reduce((s, r) => s + cents(Number(r.amount)), 0) / 100,
    },
    { label: "Driver pay already settled", v2: settledV2 / 100, v3: settledV3 / 100 },
    {
      label: "Approved expenses",
      v2: approvedV2 / 100,
      v3:
        rows.expense
          .filter((e) => origin.has(e.id))
          .reduce((s, e) => s + cents(Number(e.approvedAmount ?? 0)), 0) / 100,
    },
  ];
  return { rows, origin, previousTrips, toGeocode, blobs, issues, unsettled, unbilled, v2Pay, totals };
}
