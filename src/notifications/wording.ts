import { notificationType } from "./catalog.js";
import type { NotificationRow } from "./create.js";

// What a notification says and opens: its type's words, worked out from the
// row when it is read, never stored. The list, the stream, webhooks and push
// messages all take them from here, so they agree.
export type Wording = { title: string; body: string; path: string; urgency: "high" | "normal" };

const failed = new Set<string>();

export function wordingOf(
  row: Pick<NotificationRow, "type" | "entityKind" | "entityId" | "payload">,
): Wording {
  // A type no loaded code raises (a removed module's, or one from before the
  // catalog) has only its name to show.
  const plain: Wording = { title: row.type, body: "", path: "/", urgency: "normal" };
  const def = notificationType(row.type);
  if (!def) return plain;
  const entity = { kind: row.entityKind ?? "", id: row.entityId ?? "" };
  // A module words its own types: one that throws on an old row must not
  // take the whole list, or the stream, down with it.
  try {
    return {
      title: String(def.title(row.payload)),
      body: String(def.body(row.payload)),
      path: String(def.path(entity, row.payload)),
      urgency: def.urgency,
    };
  } catch (err) {
    // Once per type: a list of old rows is read again and again.
    if (!failed.has(row.type)) {
      failed.add(row.type);
      console.error(
        `notifications: wording a ${row.type} failed:`,
        err instanceof Error ? err.name : "error",
      );
    }
    return { ...plain, urgency: def.urgency };
  }
}
