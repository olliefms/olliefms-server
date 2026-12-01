import { isScope, type Scope } from "./scopes.js";

// An identity provider has one scope namespace, so a scope travels with a prefix.
// The catalog, policies and the database use the short name.
export const DEFAULT_SCOPE_PREFIX = "olliefms:";

// A non-empty prefix must match this. It keeps every wire name inside the
// characters a scope name may use. The empty prefix means plain names.
export const SCOPE_PREFIX_PATTERN = /^[a-z0-9][a-z0-9._-]*:$/;

export function toWire(scope: Scope, prefix: string): string {
  return `${prefix}${scope}`;
}

// Anything without the prefix, and anything the catalog does not name, is null.
export function fromWire(wire: string, prefix: string): Scope | null {
  if (!wire.startsWith(prefix)) return null;
  const name = wire.slice(prefix.length);
  return isScope(name) ? name : null;
}
