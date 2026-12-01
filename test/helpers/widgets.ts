import { z } from "zod";
import { registerAction } from "../../src/actions/registry.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { fields, type Internal, internal } from "../../src/policy/present.js";
import { scopeMask } from "../../src/policy/scopeMask.js";
import { ALLOW, deny, type Policy } from "../../src/policy/types.js";

export type Widget = { id: string; owner: string; pokes: number; secret: string };
export const widgets = new Map<string, Widget>();

// A widget's owner is a principal id. A built-in account's principal has the
// user's id, so seeding with a user id still matches.
// Gated like the money fields of a load: a dispatcher sees the owner, an owner or
// fleet_manager sees the secret too, and a driver sees neither.
const base = fields<Widget>()("id", "pokes");
const gated = [
  { scope: SCOPE.ratesRead, fields: fields<Widget>()("owner") },
  { scope: SCOPE.payRead, fields: fields<Widget>()("secret") },
];

export const widgetPolicy: Policy<Widget, null> = {
  listFilter: () => null,
  canRead: (p, row) =>
    p.kind !== "anonymous" &&
    (p.kind === "device" ? false : p.scopes.includes(SCOPE.maintenanceDelete) || row.owner === p.principalId),
  fieldMask: (p) =>
    p.kind === "user" || p.kind === "apikey" || p.kind === "token"
      ? scopeMask(p.scopes, base, gated)
      : new Set(),
  canAct: (p, action, row) => {
    if (p.kind === "anonymous" || p.kind === "device") return deny("no user");
    if (action === "poke" && row && row.owner !== p.principalId && !p.scopes.includes(SCOPE.systemAdmin))
      return deny("not your widget");
    return ALLOW;
  },
};

export function registerWidgetActions() {
  registerAction({
    resource: "widgets",
    name: "poke",
    // Owner and fleet_manager hold it. A driver does not unless granted it.
    scope: SCOPE.maintenanceDelete,
    summary: "Poke a widget",
    input: z.object({ times: z.number().int().min(1).default(1) }),
    output: z.object({
      id: z.string(),
      owner: z.string().optional(),
      pokes: z.number(),
      secret: z.string().optional(),
    }),
    mcp: { name: "poke_widget", description: "Poke a widget one or more times.", aliases: ["widget_poke"] },
    policy: widgetPolicy,
    load: async (_ctx, id) => {
      const w = widgets.get(id);
      return w ? internal(w) : null;
    },
    handler: async (_ctx, row, input) => {
      row.pokes += input.times ?? 1;
      return row as Internal<Widget>;
    },
  });
}
export const seedWidget = (id: string, owner: string) =>
  widgets.set(id, { id, owner, pokes: 0, secret: "s" });
