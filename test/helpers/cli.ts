import { PassThrough } from "node:stream";
import { asc } from "drizzle-orm";
import { expect } from "vitest";
import { run } from "../../src/cli/run.js";
import { adminAudit, authFailure, user as userTable } from "../../src/db/schema/index.js";
import type { TestApp } from "./app.js";

// Every password a test hands to the CLI. No output and no audit row may carry one.
export const SECRETS = {
  first: "correct horse battery",
  second: "staple lantern orbit",
  third: "violet kettle harbor",
} as const;

// better-auth's stored form: hex salt, colon, hex key.
export const HASH_SHAPE = /[0-9a-f]{32}:[0-9a-f]{128}/;
const RESERVED_ADDRESS = /@(?:[a-z0-9-]+\.)*invalid(?![a-z0-9-])/i;
const FORBIDDEN_KEYS =
  /^(password|passwordHash|hash|token|secret|secretHash|pin|pinHash|key|publicKey|credentialID|accessToken|refreshToken|idToken)$/i;

export function cliEnv(url: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    DATABASE_URL: url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: "http://localhost:3000",
    RP_ID: "localhost",
    RP_ORIGIN: "http://localhost:3000",
    ...extra,
  };
}

function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([k, v]) => [k, ...keysOf(v)]);
}

export function assertCleanOutput(text: string) {
  for (const secret of Object.values(SECRETS)) expect(text).not.toContain(secret);
  expect(text).not.toMatch(HASH_SHAPE);
  expect(text).not.toMatch(RESERVED_ADDRESS);
  expect(text).not.toContain("Failed query");
}

export type CliOptions = {
  env?: Record<string, string>;
  // Piped input: written and closed.
  stdin?: string | Buffer;
  // Keystrokes on a terminal. The stream stays open.
  tty?: string | string[];
};

export async function cli(t: { url: string }, argv: string[], options: CliOptions = {}) {
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (raw: boolean) => void };
  const rawModes: boolean[] = [];
  if (options.tty !== undefined) {
    stdin.isTTY = true;
    stdin.setRawMode = (raw) => {
      rawModes.push(raw);
    };
    for (const chunk of [options.tty].flat()) stdin.write(chunk);
  } else {
    stdin.end(options.stdin ?? "");
  }
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    env: cliEnv(t.url, options.env),
    stdin,
    stdout: {
      write: (s: string) => {
        stdout += s;
        return true;
      },
    },
    stderr: {
      write: (s: string) => {
        stderr += s;
        return true;
      },
    },
  });
  // Every run, whatever it was testing, must keep secrets out of both streams.
  assertCleanOutput(stdout);
  assertCleanOutput(stderr);
  return {
    code,
    stdout,
    stderr,
    rawModes,
    // biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary command output
    json(): any {
      const value = JSON.parse(stdout);
      expect(keysOf(value).filter((k) => FORBIDDEN_KEYS.test(k))).toEqual([]);
      return value;
    },
  };
}

// The audit rows a step added, oldest first.
export async function auditDuring<T>(t: TestApp, step: () => Promise<T>) {
  const before = new Set((await t.db.select({ id: adminAudit.id }).from(adminAudit)).map((r) => r.id));
  const result = await step();
  const rows = (await t.db.select().from(adminAudit).orderBy(asc(adminAudit.at), asc(adminAudit.id))).filter(
    (r) => !before.has(r.id),
  );
  for (const row of rows) {
    const text = JSON.stringify(row);
    assertCleanOutput(text);
    expect(text).not.toContain("@");
  }
  return { result, rows };
}

// Removes every user and, by cascade, their sessions, accounts, passkeys and
// devices, and the sign-in limiter rows. The audit table is append-only and stays.
export async function removeAllUsers(t: TestApp) {
  await t.db.delete(userTable);
  await t.db.delete(authFailure);
}

export const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST" as const,
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});
