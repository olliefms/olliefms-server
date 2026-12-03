import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import type { terminal } from "../db/schema/index.js";
import { registerEventVisibility } from "../events/policy.js";
import { fields, internal, present } from "./present.js";

// Who may see and change terminals, and what of a terminal is shown. Every
// field is shown to a caller who may read terminals; terminals:write answers
// with the terminal it changed, so it sees the same fields.

type TerminalRow = typeof terminal.$inferSelect;

export type TerminalView = {
  id: string;
  name: string;
  facilityId: string | null;
  timezone: string;
  notes: string | null;
  isDefault: boolean;
  archived: boolean;
  archivedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const SHOWN = fields<TerminalView>()(
  "id",
  "name",
  "facilityId",
  "timezone",
  "notes",
  "isDefault",
  "archived",
  "archivedAt",
  "createdBy",
  "createdAt",
  "updatedAt",
);
const NOTHING = fields<TerminalView>()();

export const terminalFieldMask = (p: SignedIn) =>
  covers(p.scopes, SCOPE.terminalsRead) || covers(p.scopes, SCOPE.terminalsWrite) ? SHOWN : NOTHING;

// Terminals have no :self form: a caller reaches all of them or none.
export const terminalReach = (p: SignedIn) => reachOf(p, SCOPE.terminalsRead);
export const canReadTerminal = (p: SignedIn) =>
  inReach(terminalReach(p), { driverProfileIds: [], truckId: null });

function viewOf(row: TerminalRow): TerminalView {
  return {
    id: row.id,
    name: row.name,
    facilityId: row.facilityId,
    timezone: row.timezone,
    notes: row.notes,
    isDefault: row.isDefault,
    archived: row.archivedAt !== null,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const presentTerminal = (p: SignedIn, row: TerminalRow) =>
  present(internal(viewOf(row)), terminalFieldMask(p));

// A terminal's events go to whoever may read terminals.
registerEventVisibility("terminal", (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.terminalsRead));
