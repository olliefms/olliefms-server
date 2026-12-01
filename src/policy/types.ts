import type { Principal } from "../core/auth/principal.js";

export type Allow = { allow: true };
export type Deny = { deny: string };
export const ALLOW: Allow = { allow: true };
export const deny = (reason: string): Deny => ({ deny: reason });
export const isDeny = (v: unknown): v is Deny => typeof v === "object" && v !== null && "deny" in v;

export type FieldSet<Row> = ReadonlySet<keyof Row & string>;

export interface Policy<Row, Filter> {
  listFilter(p: Principal): Filter | Deny;
  canRead(p: Principal, row: Row): boolean;
  fieldMask(p: Principal): FieldSet<Row>;
  canAct(p: Principal, action: string, row?: Row): Allow | Deny;
}
