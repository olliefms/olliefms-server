export const SENSITIVE_FIELDS: Record<string, readonly string[]> = {
  loads: ["internal_notes", "rate_items", "quoted_rate_items", "invoice_number", "invoice_date"],
  load_stops: ["internal_notes"],
  trips: ["internal_notes"],
  trip_stops: ["internal_notes"],
  users: ["email", "roles", "extra_scopes", "token_version"],
  driver_profiles: ["pay_overrides", "internal_notes", "license_number"],
  assets: ["internal_notes"],
  devices: ["secret_hash", "enrolment_code_hash", "public_key_jwk"],
  api_keys: ["hash"],
};

export function assertMaskExcludesSensitive(resource: string, mask: ReadonlySet<string>) {
  const leaked = (SENSITIVE_FIELDS[resource] ?? []).filter((f) => mask.has(f));
  if (leaked.length)
    throw new Error(`Driver mask for ${resource} leaks sensitive fields: ${leaked.join(", ")}`);
}
