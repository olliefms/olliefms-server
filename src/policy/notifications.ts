import { eq, type SQL } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import { notification } from "../db/schema/index.js";
import type { NotificationRow } from "../notifications/create.js";
import { wordingOf } from "../notifications/wording.js";
import { fields, internal, present } from "./present.js";

// Who sees a notification, and what of it is shown. A notification is always
// its recipient's own, on every path: the list, mark-read, the stream's live
// frames and its Last-Event-ID replay. notifications:read and
// notifications:write admit the caller to the routes; there is no scope for any
// particular notification and no reach beyond the caller's own.

export type NotificationView = {
  id: number;
  type: string;
  entityKind: string | null;
  entityId: string | null;
  payload: Record<string, unknown>;
  title: string;
  body: string;
  path: string;
  urgency: "high" | "normal";
  createdAt: string;
  readAt: string | null;
  causeEventId: number | null;
};

const SHOWN = fields<NotificationView>()(
  "id",
  "type",
  "entityKind",
  "entityId",
  "payload",
  "title",
  "body",
  "path",
  "urgency",
  "createdAt",
  "readAt",
  "causeEventId",
);

// The rows a caller reaches, as a filter for every query that reads them.
export const notificationReach = (p: SignedIn): SQL => eq(notification.recipientPrincipalId, p.principalId);

// The same rule for a row already loaded, such as one the bus delivers.
export const notificationVisibleTo = (p: SignedIn, row: NotificationRow): boolean =>
  row.recipientPrincipalId === p.principalId;

export function presentNotification(row: NotificationRow) {
  const view: NotificationView = {
    id: row.id,
    type: row.type,
    entityKind: row.entityKind,
    entityId: row.entityId,
    payload: row.payload,
    ...wordingOf(row),
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
    causeEventId: row.causeEventId,
  };
  return present(internal(view), SHOWN);
}
