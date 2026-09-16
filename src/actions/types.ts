import type { z } from "zod";
import type { AppDeps } from "../app.js";
import type { Principal } from "../auth/principal.js";
import type { Db } from "../db/client.js";
import type { Internal } from "../policy/present.js";
import type { Policy } from "../policy/types.js";

export type ActionContext = { db: Db; tx: Db; principal: Principal; deps: AppDeps; now: Date };

export type ActionDefinition<Row extends object, In, Out> = {
  resource: string;
  name: string;
  scope: string;
  summary: string;
  input: z.ZodType<In>;
  output: z.ZodType<Out>;
  mcp: { name: string; description: string; aliases?: string[] };
  policy: Policy<Row, unknown>;
  load(ctx: ActionContext, id: string): Promise<Internal<Row> | null>;
  handler(ctx: ActionContext, row: Internal<Row>, input: In): Promise<Internal<Row>>;
};
