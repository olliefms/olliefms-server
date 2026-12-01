export const EXIT = { error: 1, usage: 2, not_found: 3, refused: 4, migrations: 5 } as const;
export type ErrorCode = keyof typeof EXIT;

// An error whose message is written for the operator and safe to print.
export class CliError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    // A stable name for a refusal or a not-found, printed and audited.
    readonly reason?: string,
  ) {
    super(message);
    this.name = "CliError";
  }
}

export const failed = (message: string) => new CliError("error", message);
export const usage = (message: string) => new CliError("usage", message);
export const notFound = (reason: string, message: string) => new CliError("not_found", message, reason);
export const refused = (reason: string, message: string) => new CliError("refused", message, reason);

// A SQLSTATE always has a digit. A system error code (EPIPE) has none.
const SQLSTATE = /^(?=.*\d)[0-9A-Z]{5}$/;
const SYSTEM_CODE = /^E[A-Z0-9_]{2,30}$/;

// The error and its causes, outermost first.
export function errorChain(err: unknown): Array<Record<string, unknown>> {
  const chain: Array<Record<string, unknown>> = [];
  for (let at = err; at && typeof at === "object" && chain.length < 5; ) {
    chain.push(at as Record<string, unknown>);
    at = (at as { cause?: unknown }).cause;
  }
  return chain;
}

// Anything that is not a CliError prints as a code and nothing else. A drizzle
// error's message carries the query and its parameters (hashes, addresses), and a
// database message can quote row values.
export function sanitise(err: unknown): CliError {
  if (err instanceof CliError) return err;
  const codes = errorChain(err).flatMap((e) => (typeof e.code === "string" ? [e.code] : []));
  const sqlState = codes.find((code) => SQLSTATE.test(code));
  if (sqlState) return failed(`database error (SQLSTATE ${sqlState})`);
  const system = codes.find((code) => SYSTEM_CODE.test(code));
  if (system) return failed(`connection or system error (${system})`);
  return failed("unexpected error");
}
