// An address in the reserved .invalid domain stands in for "no email" and is
// never shown or copied. Migration 0018 applies the same rule in SQL.
export function isReservedEmail(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at === -1) return false;
  const domain = email
    .slice(at + 1)
    .toLowerCase()
    .replace(/\.+$/, "");
  return domain === "invalid" || domain.endsWith(".invalid");
}

// A match starts only at the start of a word, which keeps long text linear.
const PLACEHOLDER_ADDRESS = /(?<![^\s@])[^\s@]*@(?:[^\s@.]+\.)*invalid(?![a-z0-9-]|\.[a-z0-9])\.?/gi;

// Free text with every placeholder address in it replaced, for output.
export const hidePlaceholderAddresses = (text: string): string =>
  text.replace(PLACEHOLDER_ADDRESS, "(hidden)");

// An address worth keeping: it has an @ and is not a placeholder.
export const isRealEmail = (email: string): boolean => email.includes("@") && !isReservedEmail(email);
