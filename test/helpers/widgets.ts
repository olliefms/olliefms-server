import { z } from "zod";
import { registerAction } from "../../src/actions/registry.js";
import { fields, type Internal, internal } from "../../src/policy/present.js";
import { ALLOW, deny, type Policy } from "../../src/policy/types.js";

export type Widget = { id: string; owner: string; pokes: number; secret: string };
export const widgets = new Map<string, Widget>();

const mask = {
  driver: fields<Widget>()("id", "pokes"),
  dispatcher: fields<Widget>()("id", "owner", "pokes"),
  fleet_manager: fields<Widget>()("id", "owner", "pokes", "secret"),
  owner: fields<Widget>()("id", "owner", "pokes", "secret"),
};

export const widgetPolicy: Policy<Widget, null> = {
  listFilter: () => null,
  canRead: (p, row) =>
    p.kind !== "anonymous" &&
    (p.kind === "device"
      ? false
      : p.scopes.includes("*") || p.scopes.includes("widgets:write") || row.owner === p.userId),
  fieldMask: (p) =>
    p.kind === "user" || p.kind === "apikey" || p.kind === "agent"
      ? new Set(p.roles.flatMap((r) => [...mask[r]]))
      : new Set(),
  canAct: (p, action, row) => {
    if (p.kind === "anonymous" || p.kind === "device") return deny("no user");
    if (action === "poke" && row && row.owner !== p.userId && !p.scopes.includes("*"))
      return deny("not your widget");
    return ALLOW;
  },
};

export function registerWidgetActions() {
  registerAction<Widget, { times: number }, Widget>({
    resource: "widgets",
    name: "poke",
    scope: "widgets:write",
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
      row.pokes += input.times;
      return row as Internal<Widget>;
    },
  });
}
export const seedWidget = (id: string, owner: string) =>
  widgets.set(id, { id, owner, pokes: 0, secret: "s" });
