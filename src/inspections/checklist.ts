import { randomBytes } from "node:crypto";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import {
  getTenantSetting,
  type MaintenanceCategory,
  type MaintenanceUnitKind,
  setTenantSetting,
} from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { Problem } from "../http/problems.js";
import { type InspectionItem, STANDARD_ITEMS } from "./items.js";

// What a company adds to the standard inspection (decision IR4): items of its
// own, and which reports its drivers are asked for. An item taken off the list
// is kept as retired, so a report saved without signal before that still says
// what it answered.

export const CHECKLIST_KIND = "inspection_checklist" as const;
const SETTING = "inspection_checklist";
const CHECKLIST_LOCK = 0x696e7370;
export const MAX_OWN_ITEMS = 30;
// Retired ones are dropped, oldest first, past this many: over six times a full list.
const MAX_RETIRED = 200;

export type OwnItem = { key: string; label: string; category: MaintenanceCategory };
type Stored = {
  truck: Array<OwnItem & { retired?: true }>;
  trailer: Array<OwnItem & { retired?: true }>;
  askPreTrip: boolean;
  askPostTrip: boolean;
};
export type Checklist = {
  truck: OwnItem[];
  trailer: OwnItem[];
  askPreTrip: boolean;
  askPostTrip: boolean;
};
export type ChecklistPatch = {
  truck?:
    | Array<{ key?: string | undefined; label: string; category?: MaintenanceCategory | undefined }>
    | undefined;
  trailer?:
    | Array<{ key?: string | undefined; label: string; category?: MaintenanceCategory | undefined }>
    | undefined;
  askPreTrip?: boolean | undefined;
  askPostTrip?: boolean | undefined;
};

const EMPTY: Stored = { truck: [], trailer: [], askPreTrip: true, askPostTrip: true };

const stored = async (db: Pick<Tx, "select">): Promise<Stored> => ({
  ...EMPTY,
  ...(await getTenantSetting<Partial<Stored>>(db, SETTING)),
});
const shown = (s: Stored): Checklist => ({
  truck: s.truck.filter((i) => !i.retired),
  trailer: s.trailer.filter((i) => !i.retired),
  askPreTrip: s.askPreTrip,
  askPostTrip: s.askPostTrip,
});

export const checklistOf = async (db: Pick<Tx, "select">): Promise<Checklist> => shown(await stored(db));

// The items to go through on a unit now, in order, and those once asked for.
export async function itemsNow(db: Pick<Tx, "select">): Promise<{
  active: Record<MaintenanceUnitKind, InspectionItem[]>;
  retired: Record<MaintenanceUnitKind, InspectionItem[]>;
}> {
  const s = await stored(db);
  const own = (kind: MaintenanceUnitKind, retired: boolean): InspectionItem[] =>
    s[kind]
      .filter((i) => Boolean(i.retired) === retired)
      .map(({ key, label, category }) => ({ key, label, category, required: false }));
  return {
    active: {
      truck: [...STANDARD_ITEMS.truck, ...own("truck", false)],
      trailer: [...STANDARD_ITEMS.trailer, ...own("trailer", false)],
    },
    retired: { truck: own("truck", true), trailer: own("trailer", true) },
  };
}

function nextItems(kind: MaintenanceUnitKind, was: Stored["truck"], given: ChecklistPatch["truck"]) {
  if (!given) return was;
  const used = new Set<string>();
  const active = given.map((i, at): OwnItem => {
    const old = i.key === undefined ? undefined : was.find((w) => w.key === i.key);
    if (i.key !== undefined && (!old || used.has(i.key))) {
      throw new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
        errors: [
          {
            path: `${kind}.${at}.key`,
            message: old ? "is there twice" : "is not an item of yours; leave it out to add one",
          },
        ],
      });
    }
    // Other words are another item: an answer signed under the old ones keeps them.
    const key = (old?.label === i.label && old.key) || `own_${randomBytes(6).toString("hex")}`;
    used.add(key);
    return { key, label: i.label, category: i.category ?? old?.category ?? "other" };
  });
  // The newest first: a phone without signal may still answer them.
  const retired = was.filter((w) => !used.has(w.key)).map((w) => ({ ...w, retired: true as const }));
  return [...active, ...retired.slice(0, MAX_RETIRED)];
}

// Changes what is named. A list given replaces the company's items for that
// kind of unit: one with its key keeps it, one without is new.
export async function setChecklist(tx: Tx, actor: SignedIn, patch: ChecklistPatch): Promise<Checklist> {
  await lockForTenant(tx, CHECKLIST_LOCK);
  const was = await stored(tx);
  const next: Stored = {
    truck: nextItems("truck", was.truck, patch.truck),
    trailer: nextItems("trailer", was.trailer, patch.trailer),
    askPreTrip: patch.askPreTrip ?? was.askPreTrip,
    askPostTrip: patch.askPostTrip ?? was.askPostTrip,
  };
  const before = shown(was);
  const after = shown(next);
  const changed = (Object.keys(after) as (keyof Checklist)[]).filter(
    (k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]),
  );
  if (!changed.length) return before;
  await setTenantSetting(tx, SETTING, next);
  const only = (c: Checklist) => Object.fromEntries(changed.map((k) => [k, c[k]]));
  writeEvent(tx, {
    type: `${CHECKLIST_KIND}.updated`,
    entityKind: CHECKLIST_KIND,
    entityId: SETTING,
    actor,
    payload: { changed, before: only(before), after: only(after) },
  });
  return after;
}
