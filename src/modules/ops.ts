import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, lt } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { moduleConnectState } from "../db/schema/index.js";
import type { ModuleHost } from "./host.js";
import type { LoadedModule } from "./manifest.js";
import { checkSettings, type SettingsProblem } from "./settings.js";
import {
  lockState,
  type ModuleStateRow,
  saveConnection,
  saveSettings,
  setDeliveryError,
  setEnabled,
} from "./state.js";

// What an administrator does to a module, shared by the CLI (src/modules/cli.ts)
// and the API (src/modules/routes.ts). Each runs in the caller's transaction,
// which also writes the audit row.

export class ModuleOpError extends Error {
  constructor(
    readonly reason: "not-connectable" | "invalid-settings" | "invalid-state" | "not-connected",
    message: string,
    readonly problems: SettingsProblem[] = [],
  ) {
    super(message);
  }
}

async function locked(tx: Tx, m: LoadedModule): Promise<ModuleStateRow> {
  const row = await lockState(tx, m.def.name);
  if (!row) throw new Error(`module_state has no row for ${m.def.name}`);
  return row;
}

// Enabling a disabled module starts it at the newest event. Enabling one that
// is already on resumes an event delivery that had stopped, from where it
// stopped.
export async function enableModule(
  tx: Tx,
  host: ModuleHost,
  m: LoadedModule,
): Promise<{ changed: boolean; resumed: boolean }> {
  const before = await locked(tx, m);
  const changed = await setEnabled(tx, m.def.name, true);
  const resumed = !changed && before.deliveryError !== null;
  if (resumed) await setDeliveryError(tx, m.def.name, null);
  if (m.def.events) await host.queueDelivery(tx, m.def.name);
  return { changed, resumed };
}

export async function disableModule(tx: Tx, m: LoadedModule): Promise<{ changed: boolean }> {
  await locked(tx, m);
  return { changed: await setEnabled(tx, m.def.name, false) };
}

// Replaces the settings with input (src/modules/settings.ts says how secrets
// are kept). Returns the names of what changed, never a value.
export async function putSettings(
  tx: Tx,
  host: ModuleHost,
  m: LoadedModule,
  input: Record<string, unknown>,
): Promise<{ fields: string[]; secretsSet: string[]; secretsCleared: string[] }> {
  const row = await locked(tx, m);
  const stored = new Set(Object.keys(row.secrets));
  const checked = checkSettings(m.def.settings ?? {}, input, stored);
  if ("problems" in checked) {
    throw new ModuleOpError("invalid-settings", "One or more settings are invalid", checked.problems);
  }
  const { values, secrets } = checked.change;
  const sealed: Record<string, string> = { ...row.secrets };
  const secretsSet: string[] = [];
  const secretsCleared: string[] = [];
  for (const [field, value] of Object.entries(secrets)) {
    if (value === null) {
      if (field in sealed) secretsCleared.push(field);
      delete sealed[field];
    } else {
      if (!host.box) throw new Error("MODULES_SECRET_KEY is not set");
      sealed[field] = host.box.seal(m.def.name, field, value);
      secretsSet.push(field);
    }
  }
  const fields = [
    ...new Set(
      [...Object.keys(values), ...Object.keys(row.settings)].filter(
        (k) => JSON.stringify(values[k]) !== JSON.stringify(row.settings[k]),
      ),
    ),
  ];
  await saveSettings(tx, m.def.name, values, sealed);
  return { fields, secretsSet, secretsCleared };
}

export const CONNECT_STATE_TTL_MS = 10 * 60_000;

const hashState = (state: string) => createHash("sha256").update(state).digest("base64url");

export const connectRedirectUri = (publicBaseUrl: string, name: string) =>
  `${publicBaseUrl}/v1/modules/${name}/connect/callback`;

// Starts a connect flow: a single-use state, then the module's authorize URL.
// The module's start runs after the state commits, outside any transaction.
export async function startConnect(
  db: Db,
  host: ModuleHost,
  m: LoadedModule,
  input: { principalId: string; clientId: string | null; returnTo: string | null; publicBaseUrl: string },
): Promise<{ url: string; expiresAt: Date }> {
  const flow = m.def.connect;
  if (!flow) throw new ModuleOpError("not-connectable", `${m.def.name} has no connect flow`);
  const state = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + CONNECT_STATE_TTL_MS);
  const row = await db.transaction(async (tx) => {
    await tx.delete(moduleConnectState).where(lt(moduleConnectState.expiresAt, new Date()));
    await tx.insert(moduleConnectState).values({
      stateHash: hashState(state),
      module: m.def.name,
      principalId: input.principalId,
      clientId: input.clientId,
      returnTo: input.returnTo,
      expiresAt,
    });
    return locked(tx, m);
  });
  const { url } = await flow.start({
    redirectUri: connectRedirectUri(input.publicBaseUrl, m.def.name),
    state,
    settings: host.settingsOf(m, row),
  });
  if (!/^https?:\/\//i.test(url))
    throw new Error(`module ${m.def.name} returned a connect URL that is not http(s)`);
  return { url, expiresAt };
}

export type PendingConnect = { principalId: string; clientId: string | null; returnTo: string | null };

// Takes a state back: it is deleted whether or not the flow then succeeds.
export async function takeConnectState(db: Db, m: LoadedModule, state: string): Promise<PendingConnect> {
  const [row] = await db
    .delete(moduleConnectState)
    .where(
      and(
        eq(moduleConnectState.stateHash, hashState(state)),
        eq(moduleConnectState.module, m.def.name),
        gt(moduleConnectState.expiresAt, new Date()),
      ),
    )
    .returning();
  if (!row)
    throw new ModuleOpError("invalid-state", "The connect link is unknown, used or expired; start again");
  return { principalId: row.principalId, clientId: row.clientId, returnTo: row.returnTo };
}

// Records what the module's finish returned.
export async function saveConnect(
  tx: Tx,
  host: ModuleHost,
  m: LoadedModule,
  result: { credentials: Record<string, unknown>; account?: string },
): Promise<{ account: string | null }> {
  await locked(tx, m);
  if (!host.box) throw new Error("MODULES_SECRET_KEY is not set");
  const account = result.account ? result.account.slice(0, 200) : null;
  await saveConnection(tx, m.def.name, {
    credentials: host.box.seal(m.def.name, "credentials", JSON.stringify(result.credentials)),
    account,
  });
  return { account };
}

// Drops the credentials. Returns what they were, for the module's disconnect,
// which the caller runs after commit.
export async function dropConnect(
  tx: Tx,
  host: ModuleHost,
  m: LoadedModule,
): Promise<{ changed: boolean; credentials: Record<string, unknown> | null; row: ModuleStateRow }> {
  const row = await locked(tx, m);
  if (row.credentials === null) return { changed: false, credentials: null, row };
  let credentials: Record<string, unknown> | null = null;
  try {
    credentials = host.credentialsOf(m, row);
  } catch {
    // Unreadable (the key changed): dropped all the same.
  }
  await saveConnection(tx, m.def.name, null);
  return { changed: true, credentials, row };
}
