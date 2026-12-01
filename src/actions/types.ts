import type { z } from "zod";
import type { Principal } from "../core/auth/principal.js";
import type { Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Db } from "../db/client.js";
import type { Internal } from "../policy/present.js";
import type { Policy } from "../policy/types.js";

// Handlers get tx but no db, not even via deps, so their writes roll back with the action's event.
export type ActionContext = { tx: Db; principal: Principal; deps: Omit<AppDeps, "db">; now: Date };

export type ActionDefinition<Row extends object, In, Out> = {
  resource: string;
  name: string;
  scope: Scope;
  summary: string;
  input: z.ZodType<In>;
  output: z.ZodType<Out>;
  mcp: { name: string; description: string; aliases?: string[] };
  policy: Policy<Row, unknown>;
  load(ctx: ActionContext, id: string): Promise<Internal<Row> | null>;
  handler(ctx: ActionContext, row: Internal<Row>, input: In): Promise<Internal<Row>>;
};
