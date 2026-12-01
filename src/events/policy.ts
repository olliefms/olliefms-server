import type { Principal } from "../core/auth/principal.js";
import type { EventRow } from "./journal.js";

type Visibility = (p: Principal, e: EventRow) => boolean;
const byKind = new Map<string, Visibility>();

export const registerEventVisibility = (entityKind: string, fn: Visibility) => {
  byKind.set(entityKind, fn);
};

export const eventVisibleTo = (p: Principal, e: EventRow) => byKind.get(e.entityKind)?.(p, e) ?? false;
