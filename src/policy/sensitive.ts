import type { apikey, user } from "../db/schema/index.js";

type RowKeys<T extends { $inferSelect: object }> = (keyof T["$inferSelect"] & string)[];

export const SENSITIVE_FIELDS: Record<string, readonly string[]> = {
  users: ["email", "roles", "extraScopes"] satisfies RowKeys<typeof user>,
  api_keys: ["key"] satisfies RowKeys<typeof apikey>,
};

// For a mask every caller gets, such as the base fields of a scope mask.
export function assertMaskExcludesSensitive(resource: string, mask: ReadonlySet<string>) {
  const leaked = (SENSITIVE_FIELDS[resource] ?? []).filter((f) => mask.has(f));
  if (leaked.length) throw new Error(`Mask for ${resource} leaks sensitive fields: ${leaked.join(", ")}`);
}
