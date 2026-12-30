import { asc, eq, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { type CoverageType, customer, customerInsuranceRequirement } from "../db/schema/index.js";
import { listedOn } from "./schedule.js";
import { labelOf, type TripCompliance } from "./store.js";

// Insurance at dispatch (decisions PI16-PI18): a unit or driver not on a
// policy's schedule, an owner-operator without the cover a lease asks for,
// freight worth more than the cargo cover, hazmat without a registration or
// an endorsed driver, and a customer's own insurance requirements. All of it
// warns; none of it refuses dispatch. Warnings name the policy, never its
// limits: a dispatcher may not read them.

export type Cover = {
  recordId: string;
  label: string;
  number: string | null;
  // The limit per occurrence of this coverage line; null when not recorded.
  limit: number | null;
};

export type Holders = {
  truckId: string | null;
  trailerIds: string[];
  driverIds: string[];
  // The carrier the truck is leased to.
  carrierId: string | null;
};

const usd = (n: number) =>
  `$${n.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

const idList = (ids: string[]) =>
  sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

// The policies in force from `day` through `until` (default the same day)
// that carry this coverage, as their own type or a coverage line, held by
// the company or by one of these holders.
export async function coversOn(
  db: Pick<Tx, "execute">,
  type: CoverageType,
  day: string,
  h: Holders,
  until = day,
): Promise<Cover[]> {
  const held = [
    sql`(r.truck_id is null and r.trailer_id is null and r.driver_id is null and r.carrier_id is null)`,
    ...(h.truckId ? [sql`r.truck_id = ${h.truckId}::uuid`] : []),
    ...(h.trailerIds.length ? [sql`r.trailer_id in (${idList(h.trailerIds)})`] : []),
    ...(h.driverIds.length ? [sql`r.driver_id in (${idList(h.driverIds)})`] : []),
    ...(h.carrierId ? [sql`r.carrier_id = ${h.carrierId}::uuid`] : []),
  ];
  const rows = await db.execute(sql`select r.id, r.kind, r.type, r.name, r.number, c.limit_amount
    from compliance_record r
    left join compliance_coverage c on c.record_id = r.id and c.type = ${type}
    where r.kind = 'insurance' and r.archived_at is null and r.trip_id is null
      and (r.type = ${type} or c.id is not null)
      and (r.valid_from is null or r.valid_from <= ${day}::date)
      and (r.expires_on is null or r.expires_on >= ${until}::date)
      and (${sql.join(held, sql` or `)})
    order by r.id`);
  return rowsOf<{
    id: string;
    kind: string;
    type: string;
    name: string | null;
    number: string | null;
    limit_amount: string | null;
  }>(rows).map((r) => ({
    recordId: r.id,
    label: labelOf({ kind: r.kind as "insurance", type: r.type, name: r.name }),
    number: r.number,
    limit: r.limit_amount === null ? null : Number(r.limit_amount),
  }));
}

// Whether the carrier has a policy of its own with this coverage in force.
const carrierCovers = async (
  db: Pick<Tx, "execute">,
  carrierId: string,
  type: CoverageType,
  day: string,
  until: string,
) => {
  const { rows } = await db.execute(sql`select 1 from compliance_record r
    where r.kind = 'insurance' and r.archived_at is null and r.trip_id is null and r.carrier_id = ${carrierId}::uuid
      and (r.type = ${type} or exists (
        select 1 from compliance_coverage c where c.record_id = r.id and c.type = ${type}))
      and (r.valid_from is null or r.valid_from <= ${day}::date)
      and (r.expires_on is null or r.expires_on >= ${until}::date)
    limit 1`);
  return rows.length > 0;
};

// A raw query's rows, typed.
const rowsOf = <T>(r: { rows: unknown[] }): T[] => r.rows as T[];

// The cover with the highest recorded limit, else any.
const best = (covers: Cover[]) => [...covers].sort((a, b) => (b.limit ?? -1) - (a.limit ?? -1))[0] ?? null;

// ---- customer requirements (PI18) ----

export type Requirement = {
  type: CoverageType;
  minLimit: number | null;
  additionalInsured: boolean;
};

export async function requirementsOf(db: Pick<Tx, "select">, customerId: string): Promise<Requirement[]> {
  const rows = await db
    .select()
    .from(customerInsuranceRequirement)
    .where(eq(customerInsuranceRequirement.customerId, customerId))
    .orderBy(asc(customerInsuranceRequirement.position));
  return rows.map((r) => ({
    type: r.type,
    minLimit: r.minLimit === null ? null : Number(r.minLimit),
    additionalInsured: r.additionalInsured,
  }));
}

export async function setRequirements(tx: Tx, customerId: string, list: Requirement[]) {
  await tx
    .delete(customerInsuranceRequirement)
    .where(eq(customerInsuranceRequirement.customerId, customerId));
  if (!list.length) return;
  await tx.insert(customerInsuranceRequirement).values(
    list.map((r, i) => ({
      customerId,
      type: r.type,
      minLimit: r.minLimit === null ? null : r.minLimit.toFixed(2),
      additionalInsured: r.additionalInsured,
      position: i + 1,
    })),
  );
}

export type RequirementCheck = Requirement & {
  // reefer_breakdown is asked of reefer loads only.
  reeferOnly: boolean;
  met: boolean;
  // The policy that meets it, else the best one in force, else null.
  cover: Cover | null;
};

const meets = (c: Cover, min: number | null) => min === null || (c.limit !== null && c.limit >= min);

export async function checkRequirements(
  db: Pick<Tx, "select" | "execute">,
  customerId: string,
  day: string,
  h: Holders,
  until = day,
): Promise<RequirementCheck[]> {
  const out: RequirementCheck[] = [];
  for (const r of await requirementsOf(db, customerId)) {
    const covers = await coversOn(db, r.type, day, h, until);
    const meeting = covers.filter((c) => meets(c, r.minLimit));
    out.push({
      ...r,
      reeferOnly: r.type === "reefer_breakdown",
      met: meeting.length > 0,
      cover: best(meeting) ?? best(covers),
    });
  }
  return out;
}

// ---- dispatch ----

type TripLoad = {
  id: string;
  load_number: string;
  customer_id: string;
  customer_name: string;
  cargo_value: string | null;
  hazmat: boolean;
  equipment_type: string | null;
};
type Person = { id: string; name: string; classification: string; cdl_endorsements: string[] };
type Unit = { id: string; unit_number: string; ownership: string };

const ENDORSED_FOR_HAZMAT = ["H", "X"];
const OWNER_OPERATOR = ["owner_operator", "lease_purchase"];

// What dispatch warns of about insurance, for a trip from `day` (its first
// stop's day, or today when that has passed) through `until` (its last
// appointment's day): cover must hold the whole way.
export async function insuranceWarnings(
  tx: Pick<Tx, "select" | "execute">,
  t: TripCompliance,
  day: string,
  until = day,
): Promise<string[]> {
  const out: string[] = [];
  const loads = rowsOf<TripLoad>(
    await tx.execute(sql`select distinct l.id, l.load_number, l.customer_id, c.name as customer_name,
        l.cargo_value, l.hazmat, l.equipment_type
      from trip_stop ts
      join load_stop ls on ls.id = ts.load_stop_id
      join load l on l.id = ls.load_id
      join ${customer} c on c.id = l.customer_id
      where ts.trip_id = ${t.tripId}::uuid and ts.skipped_at is null and l.cancelled_at is null
      order by l.load_number`),
  );
  const drivers = t.driverIds.length
    ? rowsOf<Person>(
        await tx.execute(sql`select id, name, classification, cdl_endorsements from driver
          where id in (${idList(t.driverIds)}) order by name`),
      )
    : [];
  const units = rowsOf<Unit & { kind: string }>(
    await tx.execute(sql`select id, unit_number, ownership, 'truck' as kind from truck
        where id = ${t.truckId}::uuid
      union all
      select id, unit_number, ownership, 'trailer' as kind from trailer
        where ${t.trailerIds.length ? sql`id in (${idList(t.trailerIds)})` : sql`false`}`),
  );
  const unitLabel = (u: { kind: string; unit_number: string }) =>
    `${u.kind === "truck" ? "Truck" : "Trailer"} ${u.unit_number}`;
  const holders: Holders = {
    truckId: t.truckId,
    trailerIds: t.trailerIds,
    driverIds: t.driverIds,
    carrierId: t.carrierId,
  };

  // Only a fleet that keeps its policies here is told what is missing.
  const [keeps] = rowsOf<{ one: number }>(
    await tx.execute(sql`select 1 as one from compliance_record
      where kind = 'insurance' and archived_at is null limit 1`),
  );

  // Schedules (PI16): company policies in force that list units or drivers.
  const scheduling = rowsOf<{
    id: string;
    kind: string;
    type: string;
    name: string | null;
    number: string | null;
    schedules_units: boolean;
    schedules_drivers: boolean;
  }>(
    await tx.execute(sql`select id, kind, type, name, number, schedules_units, schedules_drivers
      from compliance_record
      where kind = 'insurance' and archived_at is null and trip_id is null
        and truck_id is null and trailer_id is null and driver_id is null and carrier_id is null
        and (schedules_units or schedules_drivers)
        and (valid_from is null or valid_from <= ${day}::date)
        and (expires_on is null or expires_on >= ${until}::date)
      order by id`),
  );
  if (scheduling.length) {
    const listed = await listedOn(
      tx,
      scheduling.map((p) => p.id),
      day,
      until,
    );
    for (const p of scheduling) {
      // While the truck is leased to a carrier with such a policy, that one covers it.
      if (
        t.carrierId &&
        p.type !== "other" &&
        (await carrierCovers(tx, t.carrierId, p.type as CoverageType, day, until))
      )
        continue;
      const on = listed.get(p.id) ?? new Set<string>();
      const name = `${labelOf({ kind: "insurance", type: p.type, name: p.name })}${p.number ? ` ${p.number}` : ""}`;
      if (p.schedules_units) {
        // A trailer the fleet does not own is the interchange's to cover.
        for (const u of units.filter((u) => u.kind === "truck" || u.ownership === "fleet")) {
          if (!on.has(u.id)) out.push(`${unitLabel(u)} is not on the schedule of ${name}`);
        }
      }
      if (p.schedules_drivers) {
        for (const d of drivers) {
          if (!on.has(d.id)) out.push(`${d.name} is not on the schedule of ${name}`);
        }
      }
    }
  }

  if (keeps) {
    // Owner-operators (PI17): their own injury cover, and the truck's cover
    // when it runs off dispatch.
    for (const d of drivers.filter((d) => OWNER_OPERATOR.includes(d.classification))) {
      const own = { truckId: null, trailerIds: [], driverIds: [d.id], carrierId: t.carrierId };
      const covered =
        (await coversOn(tx, "occupational_accident", day, own, until)).length ||
        (await coversOn(tx, "workers_comp", day, own, until)).length;
      if (!covered) out.push(`${d.name}: no occupational accident or workers' comp cover in force`);
    }
    const truckRow = units.find((u) => u.kind === "truck");
    if (truckRow && truckRow.ownership === "owner_operator") {
      const own = { truckId: truckRow.id, trailerIds: [], driverIds: t.driverIds, carrierId: t.carrierId };
      const covered =
        (await coversOn(tx, "non_trucking_liability", day, own, until)).length ||
        (await coversOn(tx, "bobtail", day, own, until)).length;
      if (!covered) out.push(`${unitLabel(truckRow)}: no non-trucking liability or bobtail cover in force`);
    }
  }

  // Cargo value (PI17): each load, and what rides together, against the
  // best limit per occurrence.
  const valued = loads.filter((l) => l.cargo_value !== null && Number(l.cargo_value) > 0);
  if (valued.length && keeps) {
    const covers = await coversOn(tx, "motor_truck_cargo", day, holders, until);
    const top = best(covers);
    if (!covers.length) {
      for (const l of valued) {
        out.push(`Load ${l.load_number} is worth ${usd(Number(l.cargo_value))}: no cargo cover in force`);
      }
    } else if (top?.limit == null) {
      out.push("The cargo cover in force records no limit: check it covers this freight");
    } else {
      for (const l of valued) {
        const v = Number(l.cargo_value);
        if (top.limit < v)
          out.push(`Load ${l.load_number} is worth ${usd(v)}, more than the cargo cover in force`);
      }
      const total = valued.reduce((sum, l) => sum + Math.round(Number(l.cargo_value) * 100), 0) / 100;
      if (valued.length > 1 && total > top.limit) {
        out.push(`The loads together are worth ${usd(total)}, more than the cargo cover in force`);
      }
    }
  }

  // Hazmat (PI17).
  const hazmat = loads.filter((l) => l.hazmat);
  if (hazmat.length) {
    const numbers = hazmat.map((l) => l.load_number).join(", ");
    for (const d of drivers) {
      if (!d.cdl_endorsements.some((e) => ENDORSED_FOR_HAZMAT.includes(e))) {
        out.push(`${d.name} has no hazmat (H or X) endorsement for hazmat load ${numbers}`);
      }
    }
    const [anyRecord] = rowsOf<{ one: number }>(
      await tx.execute(sql`select 1 as one from compliance_record where archived_at is null limit 1`),
    );
    if (anyRecord) {
      const [reg] = rowsOf<{ one: number }>(
        await tx.execute(sql`select 1 as one from compliance_record
          where kind = 'filing' and type = 'hazmat_registration' and archived_at is null
            and truck_id is null and trailer_id is null and driver_id is null
            and (carrier_id is null or carrier_id = ${t.carrierId}::uuid)
            and (valid_from is null or valid_from <= ${day}::date)
            and (expires_on is null or expires_on >= ${until}::date)
          limit 1`),
      );
      if (!reg) out.push(`Hazmat load ${numbers}: no PHMSA hazmat registration in force`);
    }
  }

  // Each customer's requirements (PI18).
  const customers = new Map<string, { name: string; reefer: boolean }>();
  for (const l of loads) {
    const c = customers.get(l.customer_id) ?? { name: l.customer_name, reefer: false };
    c.reefer ||= l.equipment_type === "reefer";
    customers.set(l.customer_id, c);
  }
  for (const [id, c] of customers) {
    for (const r of await checkRequirements(tx, id, day, holders, until)) {
      if (r.met || (r.reeferOnly && !c.reefer)) continue;
      const what = coverageLabel(r.type);
      out.push(
        r.minLimit === null
          ? `${c.name} asks for ${what}: none in force`
          : `${c.name} asks for ${what} of at least ${usd(r.minLimit)}: no policy in force records that much`,
      );
    }
  }
  return out;
}

export const coverageLabel = (type: CoverageType) =>
  ({
    auto_liability: "auto liability",
    motor_truck_cargo: "motor truck cargo",
    physical_damage: "physical damage",
    general_liability: "general liability",
    workers_comp: "workers' comp",
    occupational_accident: "occupational accident",
    non_trucking_liability: "non-trucking liability",
    bobtail: "bobtail",
    trailer_interchange: "trailer interchange",
    reefer_breakdown: "reefer breakdown",
    umbrella: "umbrella",
    other: "other cover",
  })[type];

// The customer, for the insurance check route.
export async function customerExists(db: Pick<Tx, "select">, id: string, lock = false) {
  const q = db.select({ id: customer.id, name: customer.name }).from(customer).where(eq(customer.id, id));
  const [row] = lock ? await q.for("no key update") : await q;
  return row;
}
