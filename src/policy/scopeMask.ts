import { hasScope, type Scope } from "../core/auth/scopes.js";
import type { FieldSet } from "./types.js";

// The fields a caller sees: the base fields, plus each gated group whose scope
// is held by that exact name. A field listed as both would be shown to everyone,
// so that is an error whatever the caller holds. A :self scope limits which
// records are reached and unmasks nothing, so it cannot gate a group.
export function scopeMask<Row>(
  held: readonly string[],
  baseFields: FieldSet<Row>,
  gated: ReadonlyArray<{ scope: Scope; fields: FieldSet<Row> }>,
): FieldSet<Row> {
  const out = new Set(baseFields);
  for (const group of gated) {
    if (group.scope.endsWith(":self")) throw new Error(`A :self scope cannot unmask fields: ${group.scope}`);
    const open = [...group.fields].filter((field) => baseFields.has(field));
    if (open.length) throw new Error(`Gated fields are also base fields: ${open.join(", ")}`);
    if (hasScope(held, group.scope)) for (const field of group.fields) out.add(field);
  }
  return out;
}
