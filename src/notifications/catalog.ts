import { type ReachPrincipal, type RecordOwners, reachOf } from "../core/auth/reach.js";
import { hasScope, SCOPE, type Scope } from "../core/auth/scopes.js";

// Every notification type the server raises (R25, decision N3). A type names
// the scope a recipient needs, who among the holders gets it, and the text a
// push message shows. Nothing raises a type that is not here.

// Who a raised notification is about, as the fanout job gets it: enough to
// decide each candidate recipient without reading the cause again.
export type Target =
  // Everyone whose reach takes in a trip with these owners. office: only
  // those who reach every trip and hold the type's scope; crew: only those who reach it as their own.
  | { kind: "trip"; owners: RecordOwners; who: "office" | "crew" }
  // Everyone holding the type's scope, and the driver named for their own.
  | { kind: "compliance"; driverId: string | null }
  // One principal.
  | { kind: "principal"; principalId: string }
  // Everyone holding one of the type's scopes (a module's notifications).
  | { kind: "holders" };

// A candidate recipient: their audience record, and their driver profile.
export type Candidate = Exclude<ReachPrincipal, { kind: "anonymous" }> & { principalId: string };

export type NotificationType = {
  // The scope a recipient needs (any one of them).
  scopes: readonly Scope[];
  // Sent by webhook too, or in-app and push only.
  webhook: boolean;
  // high: somebody has to act on it now. It is also the push's Urgency, and a
  // phone that is dozing may hold a normal one back until it wakes.
  urgency: "high" | "normal";
  title(data: Record<string, unknown>): string;
  body(data: Record<string, unknown>): string;
  // A path in the app to open, for push.
  path(entity: { kind: string; id: string }, data: Record<string, unknown>): string;
};

const str = (v: unknown, fallback = "") => (typeof v === "string" && v ? v : fallback);

const dollars = (v: unknown) => `$${(Number(v) || 0).toFixed(2)}`;

const tripPath = (_e: { kind: string; id: string }, d: Record<string, unknown>) => `/trips/${str(d.tripId)}`;

// A day as people say it: "Sep 16".
const monthDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

type ToldValue = { text?: string | null; start?: string | null; end?: string | null } | null;
type ToldChange = { what?: string; stopName?: string | null; was?: ToldValue; now?: ToldValue };

// A stop's local time as people say it: "Wed, Jan 7, 8:00 AM".
function clock(local: string, day = true): string {
  const wall = new Date(`${local.slice(0, 16)}:00Z`);
  return wall
    .toLocaleString("en-US", {
      ...(day ? { weekday: "short", month: "short", day: "numeric" } : {}),
      hour: "numeric",
      minute: "2-digit",
      timeZone: "UTC",
    })
    .replace(/\u202f/g, " ");
}
function booked(v: ToldValue | undefined): string {
  if (!v?.start) return "";
  if (!v.end || v.end === v.start) return clock(v.start);
  return `${clock(v.start)} to ${clock(v.end, v.end.slice(0, 10) !== v.start.slice(0, 10))}`;
}

function changeSaid(c: ToldChange): string {
  const stop = str(c.stopName, "a stop");
  const now = str(c.now?.text, "none");
  switch (c.what) {
    case "appointment":
      return booked(c.now) ? `${stop}: now ${booked(c.now)}` : `${stop}: appointment not booked yet`;
    case "stop_added":
      return `Added: ${stop}${booked(c.now) ? `, ${booked(c.now)}` : ""}`;
    case "stop_removed":
      return `Removed: ${stop}`;
    case "stop_order":
      return "Stops in a new order";
    case "facility":
      return `New place for ${stop}: ${now}`;
    case "address":
      return `New address for ${stop}: ${now}`;
    case "stop_name":
      return `${str(c.was?.text, "A stop")} is now called ${now}`;
    case "stop_type":
      return `${stop} is now a ${now.replaceAll("_", " ")}`;
    case "service_type":
      return `${stop}: ${now.replaceAll("_", " ")}`;
    case "reference":
      return `New number for ${stop}`;
    case "instructions":
      return `New instructions for ${stop}`;
    case "hazmat":
      return `${stop}: ${now === "yes" ? "now hazmat" : "no longer hazmat"}`;
    case "truck":
      return `Truck is now ${now}`;
    case "trailers":
      return `Trailer is now ${now}`;
    case "drivers":
      return `Drivers are now ${now}`;
    case "trip_notes":
      return "New trip notes";
    default:
      return "";
  }
}

// The first few changes in words, and how many more there are.
const SAID = 3;
function changesSaid(d: Record<string, unknown>): string {
  const changes = Array.isArray(d.changes) ? (d.changes as ToldChange[]) : [];
  const said = changes.slice(0, SAID).map(changeSaid).filter(Boolean);
  const more = Math.max(changes.length, Number(d.changeCount) || 0) - said.length;
  if (!said.length) return "";
  return more > 0 ? `${said.join(". ")}. And ${more} more` : said.join(". ");
}

export const NOTIFICATION_TYPES = {
  "stop.running_late": {
    scopes: [SCOPE.tripsRead],
    webhook: true,
    urgency: "high",
    title: (d) => `${str(d.tripNumber, "A trip")} is running late`,
    body: (d) =>
      `${str(d.stopName, "A stop")}: about ${Number(d.lateMinutes) || 0} min late` +
      (d.opensAt ? `. Closed at that time; opens ${str(d.opensAt).slice(0, 16).replace("T", " ")}` : "") +
      (d.appointmentRequired ? ". Appointment only" : ""),
    path: tripPath,
  },
  "check_call.delayed": {
    scopes: [SCOPE.tripsRead],
    webhook: true,
    urgency: "high",
    title: (d) => `${str(d.tripNumber, "A trip")} is delayed`,
    body: (d) =>
      `Reason: ${str(d.delayReason, "not given").replaceAll("_", " ")}${d.notes ? `. ${str(d.notes)}` : ""}`,
    path: tripPath,
  },
  "check_call.issue": {
    scopes: [SCOPE.tripsRead],
    webhook: true,
    urgency: "high",
    title: (d) => `Issue on ${str(d.tripNumber, "a trip")}`,
    body: (d) => str(d.notes, "A driver reported an issue"),
    path: tripPath,
  },
  "trip.dispatched": {
    scopes: [SCOPE.tripsReadSelf],
    webhook: true,
    urgency: "high",
    title: (d) => `New trip ${str(d.tripNumber)}`.trim(),
    body: (d) => (d.firstStop ? `First stop: ${str(d.firstStop)}` : "Dispatched to you"),
    path: tripPath,
  },
  "trip.changed": {
    scopes: [SCOPE.tripsReadSelf],
    webhook: true,
    urgency: "high",
    title: (d) => `${str(d.tripNumber, "Your trip")} changed`,
    body: (d) => {
      switch (d.change) {
        case "cancelled":
          return "Trip cancelled";
        case "tonu":
          return "Trip cancelled (truck ordered, not used)";
        case "undispatched":
          return "No longer dispatched. Wait for dispatch";
        case "reassigned":
          return "No longer your trip";
        default:
          return changesSaid(d) || "Check the stops";
      }
    },
    path: tripPath,
  },
  "compliance.expiring": {
    scopes: [SCOPE.complianceRead, SCOPE.meRead],
    webhook: true,
    urgency: "normal",
    title: (d) =>
      Number(d.daysLeft) <= 0
        ? `${str(d.itemLabel, "An item")} expires today`
        : `${str(d.itemLabel, "An item")} expires in ${Number(d.daysLeft)} days`,
    body: (d) => `${str(d.subject)}: ${str(d.expiresOn)}`,
    path: (_e, d) => str(d.path, "/"),
  },
  "ifta.due": {
    scopes: [SCOPE.iftaRead],
    webhook: true,
    urgency: "normal",
    title: (d) =>
      d.stage === "overdue"
        ? `${str(d.quarter)} IFTA return past due`
        : `${str(d.quarter)} IFTA return due ${str(d.dueOn)}`,
    body: (d) => (d.stage === "overdue" ? `Due ${str(d.dueOn)}. No filing recorded.` : "No filing recorded."),
    path: (_e, d) => `/ifta/returns/${str(d.quarter)}`,
  },
  "expense.reviewed": {
    scopes: [SCOPE.expensesReadSelf, SCOPE.expensesRead],
    webhook: true,
    urgency: "normal",
    title: (d) =>
      d.disposition === "rejected"
        ? `Expense rejected: ${str(d.category, "expense")}`
        : d.disposition === "partial"
          ? `Expense partly approved: ${str(d.category, "expense")}`
          : `Expense approved: ${str(d.category, "expense")}`,
    body: (d) => {
      const amount = Number(d.amount) || 0;
      const part = d.disposition === "partial" ? `$${Number(d.approvedAmount).toFixed(2)} of ` : "";
      return `${part}$${amount.toFixed(2)}${d.note ? `. ${str(d.note)}` : ""}`;
    },
    path: (e) => `/expenses/${e.id}`,
  },
  "expense.reimbursed": {
    scopes: [SCOPE.expensesReadSelf, SCOPE.expensesRead],
    webhook: true,
    urgency: "normal",
    title: (d) =>
      d.undone === true
        ? `Reimbursement undone: ${dollars(d.amount)}`
        : `You were paid back ${dollars(d.amount)}`,
    body: (d) => {
      const n = Number(d.expenses) || 1;
      const what = `${n} expense${n === 1 ? "" : "s"}`;
      if (d.undone === true) return `The office took back its record. ${what} still owed to you`;
      const how = { ach: ", by bank transfer", check: ", by check", cash: ", in cash", card: ", to a card" };
      const by = how[d.method as keyof typeof how] ?? "";
      return `${what}${by}${d.paidOn ? `, ${monthDay(str(d.paidOn))}` : ""}`;
    },
    path: (_e, d) => (d.expenseId ? `/expenses/${str(d.expenseId)}` : "/expenses"),
  },
  "maintenance.due": {
    scopes: [SCOPE.maintenanceRead],
    webhook: true,
    urgency: "normal",
    title: (d) =>
      d.state === "overdue"
        ? `${str(d.serviceName, "Maintenance")} is overdue on ${str(d.subject, "a unit")}`
        : `${str(d.serviceName, "Maintenance")} is due soon on ${str(d.subject, "a unit")}`,
    body: (d) => {
      const parts: string[] = [];
      if (typeof d.dueOn === "string") parts.push(`due ${d.dueOn}`);
      if (typeof d.dueAtMiles === "number") parts.push(`at ${d.dueAtMiles.toLocaleString("en-US")} miles`);
      if (typeof d.dueAtEngineHours === "number") parts.push(`at ${d.dueAtEngineHours} engine hours`);
      return parts.length
        ? `${str(d.programName)}: ${parts.join(", ")}`.replace(/^: /, "")
        : str(d.programName);
    },
    path: (_e, d) => `/maintenance/due?unit=${str(d.unitId)}`,
  },
  "maintenance.defect_reported": {
    scopes: [SCOPE.maintenanceRead],
    webhook: true,
    urgency: "high",
    title: (d) =>
      d.unsafe === true
        ? `Unsafe to drive: ${str(d.subject, "a unit")}`
        : `Defect reported on ${str(d.subject, "a unit")}`,
    body: (d) => `${str(d.category).replaceAll("_", " ")}: ${str(d.description)}`.replace(/^: /, ""),
    path: (_e, d) => `/maintenance/defects/${str(d.defectId)}`,
  },
  "maintenance.inspection_defects": {
    scopes: [SCOPE.maintenanceRead],
    webhook: true,
    urgency: "high",
    title: (d) =>
      d.unsafe === true
        ? `Unsafe to drive: ${str(d.unsafeUnits, "a unit")}`
        : `Inspection of ${str(d.subject, "a unit")} found ${Number(d.defects) === 1 ? "a defect" : `${Number(d.defects) || 0} defects`}`,
    body: (d) => {
      const more = (Number(d.defects) || 0) - 1;
      return `${str(d.first)}${more > 0 ? `, and ${more} more` : ""}`;
    },
    path: (_e, d) => `/maintenance/inspections/${str(d.inspectionId)}`,
  },
  "scale_ticket.overweight": {
    scopes: [SCOPE.scaleTicketsRead],
    webhook: true,
    urgency: "high",
    title: (d) => `Truck ${str(d.truckNumber, "?")} overweight`,
    body: (d) => {
      const pounds = (Number(d.overLbs) || 0).toLocaleString("en-US");
      const where = d.over === "gross" ? "gross" : `on the ${str(d.over, "axle")} axles`;
      return `${pounds} lb over ${where}${d.tripNumber ? `, trip ${str(d.tripNumber)}` : ""}`;
    },
    path: (e) => `/scale-tickets/${e.id}`,
  },
  "facility_tip.hazard": {
    scopes: [SCOPE.tripsReadSelf],
    webhook: true,
    urgency: "high",
    title: (d) => `Warning about ${str(d.facilityName, "a stop")}`,
    body: (d) => str(d.text, "Hazard reported. Open the trip"),
    path: tripPath,
  },
  "facility_tip.review": {
    scopes: [SCOPE.facilitiesWrite],
    webhook: true,
    urgency: "normal",
    title: (d) =>
      d.reason === "hazard"
        ? `Hazard reported at ${str(d.facilityName, "a facility")}`
        : d.reason === "conflicting"
          ? `Drivers disagree about ${str(d.facilityName, "a facility")}`
          : `Tip may be out of date: ${str(d.facilityName, "a facility")}`,
    body: (d) => `${str(d.topic).replaceAll("_", " ")}${d.text ? `: ${str(d.text)}` : ""}`,
    path: (_e, d) => `/facilities/${str(d.facilityId)}`,
  },
  "trailer.added_by_driver": {
    scopes: [SCOPE.assetsWrite],
    webhook: true,
    urgency: "normal",
    title: (d) => `A driver added trailer ${str(d.unitNumber)}`,
    body: (d) =>
      `${str(d.ownerName, "Owner not given")}, on truck ${str(d.truckNumber)}. Confirm its details.`,
    path: (_e, d) => `/trailers/${str(d.trailerId)}`,
  },
  "trailer.moved_by_driver": {
    scopes: [SCOPE.tripsRead],
    webhook: true,
    urgency: "normal",
    title: (d) => `Trailer ${str(d.unitNumber)} moved to truck ${str(d.truckNumber)}`,
    body: (d) =>
      `${d.ownerName ? `${str(d.ownerName)}'s trailer. ` : ""}Was on truck ${str(d.fromTruckNumber)}.`,
    path: (_e, d) => `/trailers/${str(d.trailerId)}`,
  },
  "invoice.delivery_failed": {
    scopes: [SCOPE.loadsInvoice],
    webhook: true,
    urgency: "high",
    title: (d) => `Invoice ${str(d.invoiceNumber, "")} was not delivered`.replace("  ", " "),
    body: (d) =>
      `Load ${str(d.loadNumber, "?")}: ${str(d.reason, "the email could not be sent")}. Check the address and resend.`,
    path: (e) => `/invoices/${e.id}`,
  },
  "settlement.approved": {
    scopes: [SCOPE.driverSettlementsReadSelf, SCOPE.driverSettlementsRead],
    webhook: true,
    urgency: "normal",
    title: (d) => `Settlement ${str(d.number, "statement")} is ready`,
    body: (d) => `Net pay ${dollars(d.netPay)}${d.payDate ? `, paid by ${str(d.payDate)}` : ""}`,
    path: (e) => `/settlements/${e.id}`,
  },
  "bonus.approved": {
    scopes: [SCOPE.driverSettlementsReadSelf, SCOPE.driverSettlementsRead],
    webhook: true,
    urgency: "normal",
    title: (d) => `You earned a bonus: ${str(d.name, "a bonus")}`,
    body: (d) => `${dollars(d.amount)} for ${str(d.period, "the period")}, on your next pay statement`,
    path: (_e, d) => `/drivers/${str(d.driverId)}/bonuses`,
  },
  "bonus.review_ready": {
    scopes: [SCOPE.driverSettlementsRead],
    webhook: true,
    urgency: "normal",
    title: (d) => `Review the ${str(d.name, "bonus")} for ${str(d.period, "the period")}`,
    body: (d) =>
      `For ${str(d.drivers, "1")} driver${Number(d.drivers) === 1 ? "" : "s"}, ${dollars(d.total)} so far. Nothing is paid until it is approved.`,
    path: () => "/bonuses",
  },
  "settlement.pay_due": {
    scopes: [SCOPE.driverSettlementsRead],
    webhook: true,
    urgency: "high",
    title: (d) =>
      `Pay ${str(d.driverName, "a driver")}: ${str(d.number, "a statement")} is due ${str(d.dueOn)}`,
    body: (d) =>
      `Net pay ${dollars(d.netPay)}. Leased drivers must be paid within 15 days of their paperwork.`,
    path: (e) => `/settlements/${e.id}`,
  },
  "escrow.interest_due": {
    scopes: [SCOPE.driverSettlementsRead],
    webhook: true,
    urgency: "normal",
    title: (d) => `Post escrow interest for ${str(d.driverName, "a driver")}`,
    body: (d) =>
      `${str(d.accountName, "Escrow")}: ${dollars(d.balance)}, no interest since ${str(d.since, "it opened")}.`,
    path: (e) => `/escrow-accounts/${e.id}`,
  },
  "escrow.return_due": {
    scopes: [SCOPE.driverSettlementsRead],
    webhook: true,
    urgency: "high",
    title: (d) => `Return ${str(d.driverName, "a driver")}'s escrow by ${str(d.dueOn)}`,
    body: (d) =>
      `${str(d.accountName, "Escrow")}: ${dollars(d.balance)}, due back within 45 days of the lease ending.`,
    path: (e) => `/escrow-accounts/${e.id}`,
  },
  "receivables.follow_up": {
    scopes: [SCOPE.revenueSettlementsRead],
    webhook: true,
    urgency: "normal",
    title: (d) =>
      d.reason === "promise_broken"
        ? `${str(d.customerName, "A customer")} missed a promised payment on ${str(d.invoiceNumber, "an invoice")}`
        : `Follow up on ${str(d.invoiceNumber, "an invoice")} with ${str(d.customerName, "the customer")}`,
    body: (d) =>
      d.reason === "promise_broken"
        ? `Promised by ${str(d.promisedOn)}. ${dollars(d.balance)} still owed.`
        : `${dollars(d.balance)} owed, due ${str(d.dueOn)}. Last note: ${str(d.note, "none")}`.slice(0, 200),
    path: (_e, d) => `/invoices/${str(d.invoiceId)}`,
  },
  "factoring.recourse_due": {
    scopes: [SCOPE.revenueSettlementsRead],
    webhook: true,
    urgency: "normal",
    title: (d) =>
      d.stage === "past"
        ? `${str(d.factorName, "The factor")} may now charge back ${str(d.invoiceNumber, "an invoice")}`
        : `${str(d.invoiceNumber, "An invoice")} reaches recourse with ${str(d.factorName, "the factor")} on ${str(d.recourseOn)}`,
    body: (d) => `${str(d.customerName, "The customer")} still owes ${dollars(d.balance)}.`.slice(0, 200),
    path: (_e, d) => `/invoices/${str(d.invoiceId)}`,
  },
  "factoring.submit_failed": {
    scopes: [SCOPE.revenueSettlementsRead],
    webhook: true,
    urgency: "high",
    title: (d) => `Schedule ${str(d.number)} did not reach ${str(d.factorName, "the factor")}`,
    body: (d) =>
      `${str(d.reason, "The factor's system refused it")}. Back to draft: submit it again.`.slice(0, 200),
    path: (e) => `/factoring/schedules/${e.id}`,
  },
  "tablet.silent": {
    scopes: [SCOPE.devicesRead],
    webhook: true,
    urgency: "normal",
    title: (d) => `No word from truck ${str(d.truckNumber, "?")}'s tablet`,
    body: (d) => {
      const last = d.seenAt ? `Last heard ${clock(str(d.seenAt))}` : "Not heard since pairing";
      const battery = typeof d.batteryPercent === "number" ? `, battery ${d.batteryPercent}%` : "";
      const power = d.onPower === true ? ", on power" : d.onPower === false ? ", off power" : "";
      return [
        `${last}${power}${battery}`,
        `${d.tripSilent ? "Nothing else heard from" : "On"} trip ${str(d.tripNumber)}${d.tripSilent ? " either" : ""}`,
        `Ask ${str(d.driverName, "the driver")} to check its power and open Cab`,
      ].join(". ");
    },
    path: (_e, d) => `/trucks/${str(d.truckId)}`,
  },
  "webhook.disabled": {
    scopes: [SCOPE.notificationsRead],
    webhook: false,
    urgency: "normal",
    title: () => "A webhook was turned off",
    body: (d) => `${str(d.url)} kept failing. Fix it, then turn it on.`,
    path: (e) => `/settings/webhooks/${e.id}`,
  },
} as const satisfies Record<string, NotificationType>;

export type CoreNotificationTypeName = keyof typeof NOTIFICATION_TYPES;
// A loaded module's types are `<module>.<type>` (registerModuleNotificationTypes).
export type NotificationTypeName = CoreNotificationTypeName | `${string}.${string}`;

const moduleTypes = new Map<string, Readonly<NotificationType> & { module: string }>();

export const MODULE_NOTIFICATION_TYPE_PATTERN = /^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_.]{0,63}$/;

// Adds a loaded module's notification types, before the app is built.
// Registering the same module again (the CLI runs in a test's process many
// times) replaces its own types; a name another module took throws.
export function registerModuleNotificationTypes(
  module: string,
  defs: Readonly<Record<string, NotificationType>>,
): void {
  for (const [name, def] of Object.entries(defs)) {
    if (!MODULE_NOTIFICATION_TYPE_PATTERN.test(name) || !name.startsWith(`${module}.`)) {
      throw new Error(`module ${module}: notification type ${name} must be ${module}.<type>`);
    }
    if (Object.hasOwn(NOTIFICATION_TYPES, name)) throw new Error(`module ${module}: ${name} is a core type`);
    const taken = moduleTypes.get(name);
    if (taken && taken.module !== module)
      throw new Error(`module ${module}: ${name} belongs to ${taken.module}`);
    moduleTypes.set(name, Object.freeze({ ...def, scopes: Object.freeze([...def.scopes]), module }));
  }
}

// Every type there is: the core's, then the modules', in registration order.
export const notificationTypeNames = (): NotificationTypeName[] => [
  ...(Object.keys(NOTIFICATION_TYPES) as CoreNotificationTypeName[]),
  ...(moduleTypes.keys() as Iterable<NotificationTypeName>),
];

export const isNotificationType = (t: string): t is NotificationTypeName =>
  Object.hasOwn(NOTIFICATION_TYPES, t) || moduleTypes.has(t);

// A type's definition, or null for a name no loaded code raises (a row a
// removed module left behind).
export function notificationType(t: string): NotificationType | null {
  if (Object.hasOwn(NOTIFICATION_TYPES, t)) return NOTIFICATION_TYPES[t as CoreNotificationTypeName];
  return moduleTypes.get(t) ?? null;
}

// Whether this candidate gets a notification of this type about this target.
export function reaches(type: NotificationTypeName, target: Target, c: Candidate): boolean {
  const def = notificationType(type);
  if (!def) return false;
  switch (target.kind) {
    case "holders":
      return def.scopes.some((s) => hasScope(c.scopes, s));
    case "principal":
      return c.principalId === target.principalId && def.scopes.some((s) => hasScope(c.scopes, s));
    case "compliance":
      if (hasScope(c.scopes, SCOPE.complianceRead)) return true;
      // A driver's own licence and medical card, to that driver.
      return (
        target.driverId !== null &&
        c.kind === "token" &&
        c.driverProfileId === target.driverId &&
        hasScope(c.scopes, SCOPE.meRead)
      );
    case "trip": {
      const reach = reachOf(c, SCOPE.tripsRead);
      // Their own trip, also for one who drives and reads every trip: an owner-operator.
      if (
        target.who === "crew" &&
        reach.kind === "all" &&
        c.kind === "token" &&
        c.driverProfileId &&
        target.owners.driverProfileIds.includes(c.driverProfileId)
      )
        return true;
      if (target.who === "office")
        return reach.kind === "all" && def.scopes.some((s) => hasScope(c.scopes, s));
      if (reach.kind !== "own") return false;
      if (reach.driverProfileId !== null && target.owners.driverProfileIds.includes(reach.driverProfileId))
        return true;
      return reach.truckId !== null && reach.truckId === target.owners.truckId;
    }
  }
}
