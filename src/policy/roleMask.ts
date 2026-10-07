import type { Role } from "../auth/roles.js";
import type { FieldSet } from "./types.js";

export function unionMask<Row>(roles: Role[], masks: Record<Role, FieldSet<Row>>): FieldSet<Row> {
  const out = new Set<keyof Row & string>();
  for (const r of roles) for (const f of masks[r]) out.add(f);
  return out;
}
