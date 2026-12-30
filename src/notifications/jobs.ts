import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { scanTablets } from "../attention/scan.js";
import { scanBonuses } from "../bonuses/scan.js";
import { COMPLIANCE_KIND, recordsToScan, type ScanRecord } from "../compliance/store.js";
import type { NotificationsConfig } from "../config.js";
import type { Db } from "../db/client.js";
import {
  driver,
  getTenantSetting,
  notification,
  setTenantSetting,
  terminal,
  trailer,
  truck,
} from "../db/schema/index.js";
import { scanFactoring } from "../factoring/scan.js";
import type { Feature } from "../features/catalog.js";
import { featureOn } from "../features/store.js";
import { fleetToday, fleetZone } from "../fleet/common.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { scanIftaDue } from "../ifta/due.js";
import { queueIftaDistanceIfOn } from "../ifta/job.js";
import { enqueue } from "../jobs/queue.js";
import type { JobHandler } from "../jobs/runner.js";
import { LEASE_KIND, leasesToScan } from "../leases/store.js";
import { scanMaintenanceDue } from "../maintenance/due.js";
import { queuePerDiemIfOn } from "../perDiem/count.js";
import { scanReceivables } from "../receivables/scan.js";
import { scanSettlements } from "../settlements/scan.js";
import { asSystem } from "../tenancy/context.js";
import { tenantOverrides } from "../tenancy/settings.js";
import { forEachTenant } from "../tenancy/store.js";
import { pruneDeliveryLog } from "../webhooks/store.js";
import { raiseFromJob } from "./raise.js";

// The notifications' timed jobs: the compliance scan (decision N6) and the
// prune of old notifications and webhook delivery logs. Boot queues both, one
// per install by its dedupe key; each queues itself again.

export const COMPLIANCE_JOB = "compliance.scan";
export const NOTIFICATIONS_PRUNE_JOB = "notifications.prune";
const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
// Notices go out from this local hour on, once a local day per time zone.
export const SCAN_HOUR = 6;

export const queueComplianceScan = (db: Db, runAfter = new Date()) =>
  // Instance-level: the job scans each tenant in turn.
  asSystem(() => enqueue(db, { kind: COMPLIANCE_JOB, dedupeKey: COMPLIANCE_JOB, maxAttempts: 5, runAfter }));
export const queueNotificationsPrune = (db: Db, runAfter = new Date()) =>
  asSystem(() =>
    enqueue(db, {
      kind: NOTIFICATIONS_PRUNE_JOB,
      dedupeKey: NOTIFICATIONS_PRUNE_JOB,
      maxAttempts: 5,
      runAfter,
    }),
  );

const nextHour = (now: Date) => new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS + HOUR_MS + 60_000);

const localParts = (now: Date, zone: string) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
};

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

export type ComplianceItem = {
  kind: typeof DRIVER_KIND | "truck" | "trailer" | typeof COMPLIANCE_KIND;
  id: string;
  subject: string;
  field: string;
  itemLabel: string;
  expiresOn: string | null;
  zone: string | null;
  driverId: string | null;
  // For a compliance record: which paper, and who holds it (null: the company).
  record?: Pick<ScanRecord, "kind" | "type" | "name" | "holder">;
};

// Every compliance date there is, with the time zone it is judged in: its
// terminal's, else the company's (fleetZone).
export async function complianceItems(db: Db): Promise<ComplianceItem[]> {
  const fallback = await fleetZone(db);
  const out: ComplianceItem[] = [];
  const drivers = await db
    .select({
      id: driver.id,
      name: driver.name,
      license: driver.licenseExpiresOn,
      medical: driver.medicalCardExpiresOn,
      tz: terminal.timezone,
    })
    .from(driver)
    .leftJoin(terminal, eq(terminal.id, driver.terminalId))
    .where(
      and(
        isNull(driver.archivedAt),
        or(isNull(driver.terminatedOn), sql`${driver.terminatedOn} > current_date`),
      ),
    );
  for (const d of drivers) {
    const base = {
      kind: DRIVER_KIND,
      id: d.id,
      subject: d.name,
      zone: d.tz ?? fallback,
      driverId: d.id,
    };
    out.push({ ...base, field: "licenseExpiresOn", itemLabel: "Driver's license", expiresOn: d.license });
    out.push({ ...base, field: "medicalCardExpiresOn", itemLabel: "Medical card", expiresOn: d.medical });
  }
  for (const [kind, table] of [
    ["truck", truck],
    ["trailer", trailer],
  ] as const) {
    const rows = await db
      .select({
        id: table.id,
        unit: table.unitNumber,
        inspection: table.inspectionDueOn,
        registration: table.registrationExpiresOn,
        tz: terminal.timezone,
      })
      .from(table)
      .leftJoin(terminal, eq(terminal.id, table.terminalId))
      .where(isNull(table.archivedAt));
    for (const r of rows) {
      const name = `${kind === "truck" ? "Truck" : "Trailer"} ${r.unit}`;
      const base = { kind, id: r.id, subject: name, zone: r.tz ?? fallback, driverId: null };
      out.push({
        ...base,
        field: "inspectionDueOn",
        itemLabel: "Annual inspection",
        expiresOn: r.inspection,
      });
      out.push({
        ...base,
        field: "registrationExpiresOn",
        itemLabel: "Registration",
        expiresOn: r.registration,
      });
    }
  }
  // Permits, filings and policies nothing replaces yet (PI12).
  const zones = new Map(
    (await db.select({ id: terminal.id, tz: terminal.timezone }).from(terminal)).map((r) => [r.id, r.tz]),
  );
  const records = (await featureOn(db, "compliance"))
    ? await recordsToScan(db, await fleetToday(db, new Date()))
    : [];
  for (const r of records) {
    out.push({
      kind: COMPLIANCE_KIND,
      id: r.id,
      subject: r.subject,
      field: "expiresOn",
      itemLabel: r.itemLabel,
      expiresOn: r.expiresOn,
      zone: (r.terminalId && zones.get(r.terminalId)) || fallback,
      // A driver's own paper for the cab (a TWIC card) reminds the driver
      // too; they read it in their permit book.
      driverId: r.carryInCab ? r.driverId : null,
      record: { kind: r.kind, type: r.type, name: r.name, holder: r.holder },
    });
  }
  return out;
}

// Leases about to end with trucks still on them. Not in complianceItems: the
// needs-attention list has no item for one yet.
type LeaseItem = Omit<ComplianceItem, "kind"> & { kind: typeof LEASE_KIND };
async function leaseEnds(db: Db): Promise<LeaseItem[]> {
  if (!(await featureOn(db, "compliance"))) return [];
  const zone = await fleetZone(db);
  return (await leasesToScan(db)).map((l) => ({
    kind: LEASE_KIND,
    id: l.id,
    subject: l.carrierName,
    field: "endsOn",
    itemLabel: "Lease",
    expiresOn: l.endsOn,
    zone,
    driverId: null,
  }));
}

const pathOf = (i: ComplianceItem | LeaseItem) =>
  i.kind === COMPLIANCE_KIND
    ? `/compliance/records/${i.id}`
    : i.kind === LEASE_KIND
      ? `/compliance/leases/${i.id}`
      : `/${i.kind}s/${i.id}`;

// Raises compliance.expiring for each date that is exactly one of the notice
// days away, once a local day per time zone, from SCAN_HOUR local time on.
export async function scanCompliance(db: Db, config: NotificationsConfig, now = new Date()): Promise<number> {
  const all = [...(await complianceItems(db)), ...(await leaseEnds(db))].filter((i) => i.expiresOn !== null);
  const noticeDays = (await tenantOverrides(db)).complianceNoticeDays ?? config.complianceNoticeDays;
  const zones = [...new Set(all.map((i) => i.zone as string))];
  let raised = 0;
  for (const zone of zones) {
    const local = localParts(now, zone);
    if (local.hour < SCAN_HOUR) continue;
    const key = `compliance_scan:${zone}`;
    if ((await getTenantSetting<string>(db, key)) === local.date) continue;
    for (const i of all.filter((x) => x.zone === zone)) {
      const daysLeft = daysBetween(local.date, i.expiresOn as string);
      if (!noticeDays.includes(daysLeft)) continue;
      await raiseFromJob(db, {
        type: "compliance.expiring",
        entity: { kind: i.kind, id: i.id },
        data: {
          subject: i.subject,
          item: i.field,
          itemLabel: i.itemLabel,
          expiresOn: i.expiresOn,
          daysLeft,
          path: pathOf(i),
          // Where the driver reads it: their own papers are in the permit book,
          // their licence and medical card dates on their profile.
          ...(i.driverId ? { selfPath: i.kind === COMPLIANCE_KIND ? "/me/permit-book" : "/me/driver" } : {}),
        },
        // Licence and medical card go to the driver too.
        target: { kind: "compliance", driverId: i.driverId },
        key: `compliance:${i.kind}:${i.id}:${i.field}:${i.expiresOn}:${daysLeft}`,
      });
      raised++;
    }
    await setTenantSetting(db, key, local.date);
  }
  return raised;
}

export function complianceScanHandler(db: Db, config: NotificationsConfig, wake?: () => void): JobHandler {
  return {
    kind: COMPLIANCE_JOB,
    lane: "default",
    recurring: true,
    maxAttempts: 5,
    backoff: { baseMs: 60_000, capMs: HOUR_MS },
    async run() {
      const now = new Date();
      let raised = 0;
      // Each check stands alone: one that fails (one tenant's bad data, say)
      // holds back neither the tenant's others nor the next tenant. A check
      // marks its day done only at the end, so the next hour tries it again.
      // One of a feature that is off is left out, and its day not marked done: once
      // on again, the next hour says what is due then.
      const checks: Array<[string, () => Promise<number>, Feature?]> = [
        ["compliance", () => scanCompliance(db, config, now)],
        // Preventive maintenance due (MA5).
        ["maintenance", () => scanMaintenanceDue(db, now, SCAN_HOUR), "maintenance"],
        // Settlement pay due and escrow notices (ST13, ST14).
        ["settlements", () => scanSettlements(db, now, SCAN_HOUR), "driver_pay"],
        // Bonuses of periods that are over, to be reviewed.
        ["bonuses", () => scanBonuses(db, now, SCAN_HOUR), "driver_pay"],
        // The hourly count of days away, for a company that pays per diem.
        ["per diem", () => queuePerDiemIfOn(db, now).then(() => 0), "driver_pay"],
        // Collections follow-ups (RC11).
        ["receivables", () => scanReceivables(db, now, SCAN_HOUR), "receivables"],
        // Factoring recourse notices (FC6).
        ["factoring", () => scanFactoring(db, now, SCAN_HOUR), "factoring"],
        // IFTA returns coming due (IF15).
        ["ifta due", () => scanIftaDue(db, now, SCAN_HOUR), "ifta"],
        // Tablets gone quiet in trucks at work, at any hour.
        ["tablets", () => scanTablets(db, now)],
        // The hourly IFTA distance run (IF4) for a fleet that reports IFTA. It goes
        // on while ifta is off: positions are not kept for ever, and a quarter
        // with days missing could not be filed once it is on again.
        ["ifta distance", () => queueIftaDistanceIfOn(db).then(() => 0)],
      ];
      // An instance-level job: each tenant's fleet is scanned as that tenant.
      await forEachTenant(db, async (t) => {
        for (const [name, check, feature] of checks) {
          try {
            if (feature && !(await featureOn(db, feature))) continue;
            raised += await check();
          } catch (err) {
            console.error(`${COMPLIANCE_JOB}: ${name} for tenant ${t.id} failed:`, err);
          }
        }
      });
      if (raised) wake?.();
      await queueComplianceScan(db, nextHour(now));
    },
  };
}

const BATCH = 10_000;

// Notifications older than NOTIFICATION_RETENTION_DAYS (0 keeps them) and
// delivery log rows older than WEBHOOK_LOG_RETENTION_DAYS.
export async function pruneNotifications(db: Db, config: NotificationsConfig, now = new Date()) {
  let notifications = 0;
  if (config.retentionDays > 0) {
    const cutoff = new Date(now.getTime() - config.retentionDays * DAY_MS);
    const r = await db.execute(sql`
      delete from ${notification} where id in (
        select id from ${notification} where ${lt(notification.createdAt, cutoff)} limit ${BATCH})`);
    notifications = r.rowCount ?? 0;
  }
  const deliveries = await pruneDeliveryLog(
    db,
    new Date(now.getTime() - config.webhookLogRetentionDays * DAY_MS),
  );
  return { notifications, deliveries };
}

export function notificationsPruneHandler(db: Db, config: NotificationsConfig): JobHandler {
  return {
    kind: NOTIFICATIONS_PRUNE_JOB,
    lane: "default",
    recurring: true,
    maxAttempts: 5,
    backoff: { baseMs: 60_000, capMs: HOUR_MS },
    async run() {
      const { notifications } = await pruneNotifications(db, config);
      await queueNotificationsPrune(db, notifications >= BATCH ? new Date() : new Date(Date.now() + DAY_MS));
    },
  };
}
