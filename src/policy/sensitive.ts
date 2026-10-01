import type { apikey, user } from "../db/schema/index.js";

type RowKeys<T extends { $inferSelect: object }> = (keyof T["$inferSelect"] & string)[];

export const SENSITIVE_FIELDS: Record<string, readonly string[]> = {
  users: ["email", "roles", "extraScopes", "tokenVersion"] satisfies RowKeys<typeof user>,
  api_keys: ["key"] satisfies RowKeys<typeof apikey>,
};

export function assertMaskExcludesSensitive(resource: string, mask: ReadonlySet<string>) {
  const leaked = (SENSITIVE_FIELDS[resource] ?? []).filter((f) => mask.has(f));
  if (leaked.length)
    throw new Error(`Driver mask for ${resource} leaks sensitive fields: ${leaked.join(", ")}`);
}
