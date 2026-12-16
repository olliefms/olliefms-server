import type { SettingField, SettingValue, SettingValues } from "../module-api/index.js";

// A module's settings: the schema it declares (src/module-api), published as
// JSON Schema, and the checks a new set of values passes. Secret fields are
// write-only and kept apart (src/modules/state.ts encrypts them).

export type Fields = Readonly<Record<string, SettingField>>;

export function jsonSchemaOf(fields: Fields): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [name, f] of Object.entries(fields)) {
    const common = {
      ...(f.description ? { description: f.description } : {}),
      ...(f.secret ? { writeOnly: true } : {}),
      ...(f.default !== undefined ? { default: f.default } : {}),
    };
    if (f.type === "string") {
      properties[name] = {
        type: "string",
        ...common,
        ...(f.minLength !== undefined ? { minLength: f.minLength } : {}),
        ...(f.maxLength !== undefined ? { maxLength: f.maxLength } : {}),
        ...(f.pattern !== undefined ? { pattern: f.pattern } : {}),
      };
    } else if (f.type === "integer") {
      properties[name] = {
        type: "integer",
        ...common,
        ...(f.minimum !== undefined ? { minimum: f.minimum } : {}),
        ...(f.maximum !== undefined ? { maximum: f.maximum } : {}),
      };
    } else if (f.type === "boolean") {
      properties[name] = { type: "boolean", ...common };
    } else {
      properties[name] = { type: "string", enum: [...f.values], ...common };
    }
    if (f.required) required.push(name);
  }
  return { type: "object", additionalProperties: false, properties, required };
}

export type SettingsProblem = { path: string; message: string };

const MAX_STRING = 10_000;

function check(name: string, f: SettingField, value: unknown): string | null {
  switch (f.type) {
    case "string": {
      if (typeof value !== "string") return "must be a string";
      const max = f.maxLength ?? MAX_STRING;
      if (value.length > max) return `must be at most ${max} characters`;
      if (f.minLength !== undefined && value.length < f.minLength) {
        return `must be at least ${f.minLength} characters`;
      }
      if (f.pattern !== undefined && !new RegExp(`^(?:${f.pattern})$`, "u").test(value)) {
        return "does not match the required pattern";
      }
      return null;
    }
    case "integer":
      if (typeof value !== "number" || !Number.isSafeInteger(value)) return "must be a whole number";
      if (f.minimum !== undefined && value < f.minimum) return `must be at least ${f.minimum}`;
      if (f.maximum !== undefined && value > f.maximum) return `must be at most ${f.maximum}`;
      return null;
    case "boolean":
      return typeof value === "boolean" ? null : "must be true or false";
    case "enum":
      return typeof value === "string" && f.values.includes(value)
        ? null
        : `must be one of ${f.values.join(", ")}`;
  }
  return `${name} has an unknown type`;
}

// The outcome of a PUT: the non-secret values whole, and for each secret field
// a new value, null to clear it, or nothing to keep what is stored.
export type SettingsChange = {
  values: Record<string, SettingValue>;
  secrets: Record<string, string | null>;
};

// Checks a whole new set of settings. Non-secret fields not given take their
// default (or stay unset); secret fields not given keep what is stored, so a
// client can save the form without knowing the secrets. storedSecrets names
// the secret fields that hold a value now.
export function checkSettings(
  fields: Fields,
  input: Record<string, unknown>,
  storedSecrets: ReadonlySet<string>,
): { change: SettingsChange } | { problems: SettingsProblem[] } {
  const problems: SettingsProblem[] = [];
  const change: SettingsChange = { values: {}, secrets: {} };
  for (const name of Object.keys(input)) {
    if (!Object.hasOwn(fields, name))
      problems.push({ path: name, message: "is not a setting of this module" });
  }
  for (const [name, f] of Object.entries(fields)) {
    const given = Object.hasOwn(input, name) ? input[name] : undefined;
    if (f.secret) {
      if (given === null) change.secrets[name] = null;
      else if (given !== undefined) {
        const why = check(name, f, given);
        if (why) problems.push({ path: name, message: why });
        else change.secrets[name] = given as string;
      }
      const willHold = given === undefined ? storedSecrets.has(name) : given !== null;
      if (f.required && !willHold) problems.push({ path: name, message: "is required" });
      continue;
    }
    if (given === undefined || given === null) {
      if (f.required && f.default === undefined) problems.push({ path: name, message: "is required" });
      continue;
    }
    const why = check(name, f, given);
    if (why) problems.push({ path: name, message: why });
    else change.values[name] = given as SettingValue;
  }
  return problems.length ? { problems } : { change };
}

// The values a module's code sees: stored, else the default.
export function withDefaults(fields: Fields, stored: Record<string, unknown>): SettingValues {
  const out: SettingValues = {};
  for (const [name, f] of Object.entries(fields)) {
    if (f.secret) continue;
    const value = Object.hasOwn(stored, name) ? stored[name] : f.default;
    if (value !== undefined && value !== null) out[name] = value as SettingValue;
  }
  return out;
}
