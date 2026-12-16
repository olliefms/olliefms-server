// The small part of semver the module manifest needs: a version, and a range
// that is a caret (^1.2.3), a tilde (~1.2.3) or an exact version. Pre-release
// and build suffixes are not accepted in either.

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

type Version = [number, number, number];

export function parseVersion(text: string): Version | null {
  const m = VERSION.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

const compare = (a: Version, b: Version) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

// The exclusive upper bound of a caret range: the first non-zero part goes up.
function caretLimit([major, minor, patch]: Version): Version {
  if (major > 0) return [major + 1, 0, 0];
  if (minor > 0) return [0, minor + 1, 0];
  return [0, 0, patch + 1];
}

export function isRange(range: string): boolean {
  const body = range.startsWith("^") || range.startsWith("~") ? range.slice(1) : range;
  return parseVersion(body) !== null;
}

// Whether version satisfies range. Either one malformed: false.
export function satisfies(version: string, range: string): boolean {
  const v = parseVersion(version);
  if (!v) return false;
  const op = range.startsWith("^") || range.startsWith("~") ? range[0] : "";
  const base = parseVersion(op ? range.slice(1) : range);
  if (!base) return false;
  if (op === "") return compare(v, base) === 0;
  const limit: Version = op === "^" ? caretLimit(base) : [base[0], base[1] + 1, 0];
  return compare(v, base) >= 0 && compare(v, limit) < 0;
}
