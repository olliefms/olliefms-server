import { type ReachPrincipal, type RecordOwners, reachOf } from "../core/auth/reach.js";
import { hasScope, SCOPE, type Scope } from "../core/auth/scopes.js";

// Every notification type the server raises (R25, decision N3). A type names
// the scope a recipient needs, who among the holders gets it, and the text a
// push message shows. Nothing raises a type that is not here.

// Who a raised notification is about, as the fanout job gets it: enough to
// decide each candidate recipient without reading the cause again.
export type Target =
  // Everyone whose reach takes in a trip with these owners. office: only
  // those who reach every trip; crew: only those who reach it as their own.
  | { kind: "trip"; owners: RecordOwners; who: "office" | "crew" }
  // Everyone holding the type's scope, and the driver named for their own.
  | { kind: "compliance"; driverId: string | null }
  // One principal.
  | { kind: "principal"; principalId: string };

// A candidate recipient: their audience record, and their driver profile.
export type Candidate = Exclude<ReachPrincipal, { kind: "anonymous" }> & { principalId: string };

export type NotificationType = {
  // The scope a recipient needs (any one of them).
  scopes: readonly Scope[];
  // Sent by webhook too, or in-app and push only.
  webhook: boolean;
  urgency: "high" | "normal";
  title(data: Record<string, unknown>): string;
  body(data: Record<string, unknown>): string;
  // A path in the app to open, for push.
  path(entity: { kind: string; id: string }, data: Record<string, unknown>): string;
};

const str = (v: unknown, fallback = "") => (typeof v === "string" && v ? v : fallback);

const tripPath = (_e: { kind: string; id: string }, d: Record<string, unknown>) => `/trips/${str(d.tripId)}`;

export const NOTIFICATION_TYPES = {
  "stop.running_late": {
    scopes: [SCOPE.tripsRead],
    webhook: true,
    urgency: "high",
    title: (d) => `${str(d.tripNumber, "A trip")} is running late`,
    body: (d) =>
      `${str(d.stopName, "A stop")}: about ${Number(d.lateMinutes) || 0} minutes past the appointment`,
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
    urgency: "normal",
    title: (d) => `New trip ${str(d.tripNumber)}`.trim(),
    body: (d) => (d.firstStop ? `First stop: ${str(d.firstStop)}` : "A trip was dispatched to you"),
    path: tripPath,
  },
  "trip.changed": {
    scopes: [SCOPE.tripsReadSelf],
    webhook: true,
    urgency: "normal",
    title: (d) => `${str(d.tripNumber, "Your trip")} changed`,
    body: (d) =>
      d.change === "cancelled"
        ? "The trip was cancelled"
        : d.change === "tonu"
          ? "The trip was cancelled (truck ordered not used)"
          : d.change === "undispatched"
            ? "The trip was taken back; wait for dispatch"
            : "Its stops changed; check the trip",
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
  "webhook.disabled": {
    scopes: [SCOPE.notificationsRead],
    webhook: false,
    urgency: "normal",
    title: () => "A webhook was turned off",
    body: (d) => `${str(d.url)} kept failing. Fix it and turn it back on.`,
    path: (e) => `/settings/webhooks/${e.id}`,
  },
} as const satisfies Record<string, NotificationType>;

export type NotificationTypeName = keyof typeof NOTIFICATION_TYPES;
export const NOTIFICATION_TYPE_NAMES = Object.keys(NOTIFICATION_TYPES) as NotificationTypeName[];
export const isNotificationType = (t: string): t is NotificationTypeName => t in NOTIFICATION_TYPES;

// Whether this candidate gets a notification of this type about this target.
export function reaches(type: NotificationTypeName, target: Target, c: Candidate): boolean {
  const def: NotificationType = NOTIFICATION_TYPES[type];
  switch (target.kind) {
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
      if (target.who === "office") return reach.kind === "all";
      if (reach.kind !== "own") return false;
      if (reach.driverProfileId !== null && target.owners.driverProfileIds.includes(reach.driverProfileId))
        return true;
      return reach.truckId !== null && reach.truckId === target.owners.truckId;
    }
  }
}
