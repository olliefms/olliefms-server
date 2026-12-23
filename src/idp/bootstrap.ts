import { stat } from "node:fs/promises";
import { UUID_RE } from "../cli/args.js";
import { type AuditDraft, recordAudit } from "../cli/audit.js";
import { CliError } from "../cli/errors.js";
import type { Config } from "../config.js";
import type { Db, Tx } from "../db/client.js";
import { user as userTable } from "../db/schema/auth.js";
import { createAccount, passwordLimits } from "./cli/accounts.js";
import { readPasswordFile } from "./cli/password.js";
import { lockOwners, OWNER_ROLE } from "./ownerProtection.js";
import { USERNAME_RE } from "./users.js";

// The unattended first owner (IDP_BOOTSTRAP_OWNER_USERNAME and
// IDP_BOOTSTRAP_OWNER_PASSWORD_FILE), at boot, only while the IdP has no users
// at all. With any user, the settings are ignored and the file is not opened,
// so a file deleted after the first boot fails nothing. Otherwise a problem
// with them fails boot, with a message that names the setting and never the
// content. Two instances booting together create one owner: the second finds
// the first's user under the owner lock and writes nothing.

export const BOOTSTRAP_IGNORED =
  "IDP_BOOTSTRAP_OWNER_* is ignored: users exist; delete the password file and unset the settings";

export class BootstrapProblem extends Error {
  constructor(setting: string, problem: string) {
    super(`${setting}: ${problem}`);
    this.name = "BootstrapProblem";
  }
}

const anyUser = async (store: Db | Tx) =>
  (await store.select({ id: userTable.id }).from(userTable).limit(1)).length > 0;

export type BootstrapResult = { created: { id: string; username: string } | null };

const SETTING_FILE = "IDP_BOOTSTRAP_OWNER_PASSWORD_FILE";

// The file must be a regular file (a symbolic link to one is followed): a
// device or a pipe is refused before it is read. One its group or others may
// read is used, with a warning.
async function checkPasswordFile(path: string, warn: (line: string) => void): Promise<void> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(path);
  } catch {
    // Left to the read, whose message names neither the path nor the content.
    return;
  }
  if (!info.isFile()) throw new BootstrapProblem(SETTING_FILE, "must be a regular file");
  if ((info.mode & 0o044) !== 0) {
    warn(
      `${SETTING_FILE}: the file can be read by its group or by others; make it readable by this ` +
        "server's user only (chmod 600), and delete it once the owner exists",
    );
  }
}

export async function bootstrapOwner(
  db: Db,
  config: Config,
  log: (line: string) => void = console.log,
  warn: (line: string) => void = console.warn,
): Promise<BootstrapResult> {
  const seed = config.idp?.bootstrapOwner;
  if (!seed) return { created: null };
  if (await anyUser(db)) {
    log(BOOTSTRAP_IGNORED);
    return { created: null };
  }
  const { username, passwordFile } = seed;
  if (!USERNAME_RE.test(username) || UUID_RE.test(username)) {
    throw new BootstrapProblem(
      "IDP_BOOTSTRAP_OWNER_USERNAME",
      "must be 3 to 64 characters from a-z 0-9 . _ -, and not the form of a user id",
    );
  }
  await checkPasswordFile(passwordFile, warn);
  let password: string;
  try {
    password = await readPasswordFile(passwordFile);
  } catch (err) {
    // The CLI's messages name neither the path nor the content.
    if (err instanceof CliError) throw new BootstrapProblem("IDP_BOOTSTRAP_OWNER_PASSWORD_FILE", err.message);
    throw err;
  }
  const limits = await passwordLimits(db, config);
  if (password.length < limits.minPasswordLength || password.length > limits.maxPasswordLength) {
    throw new BootstrapProblem(
      "IDP_BOOTSTRAP_OWNER_PASSWORD_FILE",
      `the password must be ${limits.minPasswordLength} to ${limits.maxPasswordLength} characters`,
    );
  }
  const created = await db.transaction(
    async (tx) => {
      await lockOwners(tx);
      // Another instance may have won while the file was read.
      if (await anyUser(tx)) return null;
      const user = await createAccount(tx, config, { username, password, roles: [OWNER_ROLE] });
      const draft: AuditDraft = {
        target: user.id,
        detail: { username, userId: user.id, roles: [OWNER_ROLE], created: true },
      };
      await recordAudit(
        tx,
        "bootstrap owner",
        draft,
        { result: "ok" },
        { osUser: "(server)", actorPrincipalId: null, actorClientId: null },
      );
      return { id: user.id, username };
    },
    // The owner lock's count is read after the lock is held.
    { isolationLevel: "read committed" },
  );
  if (!created) {
    log(BOOTSTRAP_IGNORED);
    return { created: null };
  }
  log(
    `IDP_BOOTSTRAP_OWNER: created owner ${created.username} (${created.id}). Delete ${passwordFile} and ` +
      "unset IDP_BOOTSTRAP_OWNER_PASSWORD_FILE.",
  );
  return { created };
}
