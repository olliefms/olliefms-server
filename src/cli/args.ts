import { isScope, type Scope } from "../core/auth/scopes.js";
import { UUID_RE } from "../ids.js";
import { usage } from "./errors.js";
import { stripControls } from "./output.js";

// Argument checks. A bad value is a usage error and is not repeated back, since
// it may be a secret typed in the wrong place.

export { UUID_RE };

const NAME_MAX = 200;

// What a display name or a passkey's name may not hold, wherever it is set:
// control characters, the bidirectional marks and controls that can make a
// name read as another (ALM, LRM, RLM, the embeddings, overrides and
// isolates), the zero-width space, the word joiner and byte order mark, and
// the line and paragraph separators. ZWJ and ZWNJ stay: scripts need them.
export const UNSAFE_NAME =
  /[\p{Cc}\u061C\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;

export function nameArg(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const name = value.trim();
  if (!name || name.length > NAME_MAX || stripControls(name) !== name || UNSAFE_NAME.test(name)) {
    throw usage(`--name must be 1 to ${NAME_MAX} printable characters`);
  }
  return name;
}

// A catalog name, alone or with the configured prefix. No wildcard.
export function scopeArgs(values: readonly string[], prefix: string): Scope[] {
  const scopes = values.map((value) => {
    const name = value.startsWith(prefix) ? value.slice(prefix.length) : value;
    if (isScope(name)) return name;
    const shown = /^(?=.*[:*])[a-z0-9:*._-]{1,80}$/.test(value) ? ` ${value}` : "";
    throw usage(`unknown scope${shown}; scopes are listed in docs/scopes.md, and wildcards are not accepted`);
  });
  return [...new Set(scopes)];
}
