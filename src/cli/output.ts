import { isReservedEmail } from "../core/auth/email.js";
import type { CliError } from "./errors.js";

type Writer = { write(chunk: string): unknown };

export type CommandResult = {
  // Machine output. ok and warnings are added by the presenter.
  data: Record<string, unknown>;
  // Plain output, one line each. Empty prints nothing.
  text: string[];
  warnings?: string[];
  // A check that ran and said no (oidc verify): the output is printed in full,
  // and the command exits 4 with this reason.
  refused?: { reason: string; message: string };
};

// Dropped wherever they appear, whatever a command passes in.
const SECRET_FIELDS =
  /^(password|passwordHash|hash|token|secret|secretHash|pin|pinHash|key|publicKey|credentialID|accessToken|refreshToken|idToken)$/i;
// Addresses in the reserved .invalid domain, which stand in for "no email". A
// match starts only at the start of a word, which keeps long text linear.
const PLACEHOLDER_ADDRESS = /(?<![^\s@])[^\s@]*@(?:[^\s@.]+\.)*invalid(?![a-z0-9-]|\.[a-z0-9])\.?/gi;
// Control characters and bidirectional overrides can rewrite what a terminal shows.
const TERMINAL_CONTROL = /[\p{Cc}‪-‮⁦-⁩]/gu;

export const stripControls = (text: string) => text.replace(TERMINAL_CONTROL, "");

const clean = (text: string) => stripControls(text).replace(PLACEHOLDER_ADDRESS, "(hidden)");

function scrub(value: unknown): unknown {
  if (typeof value === "string") return clean(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(scrub);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([name]) => !SECRET_FIELDS.test(name))
      .map(([name, entry]) => [name, scrub(entry)]),
  );
}

export type UserRecord = {
  id: string;
  username: string | null;
  name: string;
  email: string;
  emailVerified: boolean;
  roles: string[];
  extraScopes: string[] | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  // Of the user's builtin principal. Null only after a change made in the database.
  principalId: string | null;
  principalStatus: string | null;
};

// Active only when the user and its principal both are. Otherwise the user's own
// value when that is not active, so an unusual stored one shows.
export function effectiveStatus(user: Pick<UserRecord, "status" | "principalStatus">): string {
  if (user.status !== "active") return user.status;
  return user.principalStatus === "active" ? "active" : "disabled";
}

// The fields of a user the CLI shows. A placeholder address is no address. status
// is the effective one, and the two it comes from are shown when they differ.
export function presentUser(user: UserRecord) {
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    email: isReservedEmail(user.email) ? null : user.email,
    emailVerified: user.emailVerified,
    roles: user.roles,
    extraScopes: user.extraScopes ?? [],
    status: effectiveStatus(user),
    ...(user.status === user.principalStatus
      ? {}
      : { userStatus: user.status, principalStatus: user.principalStatus }),
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

export const list = (values: readonly string[]) => (values.length ? values.join(", ") : "(none)");

// Left-aligned columns. Cells are cleaned first, so padding matches what prints.
export function table(rows: string[][]): string[] {
  const cells = rows.map((row) => row.map(clean));
  const widths = cells.reduce<number[]>(
    (acc, row) => row.map((cell, i) => Math.max(acc[i] ?? 0, cell.length)),
    [],
  );
  return cells.map((row) =>
    row
      .map((cell, i) => cell.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd(),
  );
}

// The only writer of command output.
export function presenter(io: { stdout: Writer; stderr: Writer }, json: boolean) {
  const line = (to: Writer, text: string) => to.write(`${text}\n`);
  const machine = (value: Record<string, unknown>) => line(io.stdout, JSON.stringify(scrub(value)));
  return {
    result({ data, text, warnings = [], refused }: CommandResult) {
      for (const warning of warnings) line(io.stderr, `warning: ${clean(warning)}`);
      if (refused) line(io.stderr, `olliefms: ${clean(refused.message)}`);
      if (json) {
        machine({
          ok: !refused,
          ...data,
          ...(warnings.length ? { warnings } : {}),
          ...(refused ? { error: { code: "refused", ...refused } } : {}),
        });
      } else for (const entry of text) line(io.stdout, clean(entry));
    },
    help(text: string) {
      if (json) line(io.stdout, JSON.stringify({ ok: true, help: text }));
      else line(io.stdout, text);
    },
    // usageText follows a usage error on stderr. It is the CLI's own text.
    failure(error: CliError, usageText?: string) {
      line(io.stderr, `olliefms: ${clean(error.message)}`);
      if (usageText) line(io.stderr, usageText);
      if (json) {
        const { code, message, reason } = error;
        machine({ ok: false, error: { code, message, ...(reason ? { reason } : {}) } });
      }
    },
  };
}
