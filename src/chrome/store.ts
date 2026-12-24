import { eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import { getTenantSetting, setTenantSetting, tenantSetting } from "../db/schema/index.js";
import { shownCache } from "../shownCache.js";

// The chrome module that draws the bars and menu of a company's office app
// (docs/operations/chrome-modules.md). A module is code, so only whoever runs
// the server names one, by the path of its description on the office app's own
// host. The company's administrators switch it off and on. The server never
// reads or serves the module: it only says which one.

export const CHROME_KEY = "chrome";
export const CHROME_PATH_MAX = 200;
// Only what is under /extensions/ is sealed by the app's host.
const CHROME_PATH = /^\/extensions\/(?:[a-z0-9][a-z0-9._-]*\/)+[a-z0-9][a-z0-9._-]*\.json$/;
export const isChromePath = (path: string) => path.length <= CHROME_PATH_MAX && CHROME_PATH.test(path);

export type CompanyChrome = { path: string; on: boolean };

export async function getChrome(db: Pick<Db, "select">): Promise<CompanyChrome | null> {
  const value = (await getTenantSetting(db, CHROME_KEY)) as Partial<CompanyChrome> | null | undefined;
  return typeof value?.path === "string" && isChromePath(value.path)
    ? { path: value.path, on: value.on === true }
    : null;
}

// For the page before sign-in, which anyone may load: the path, or null for the app's own layout.
const shown = shownCache<string | null, Pick<Db, "select">>(async (db) => {
  const chrome = await getChrome(db);
  return chrome?.on ? chrome.path : null;
});
export const shownChrome = shown.get;
// Called once a change is committed.
export const forgetChrome = shown.forget;

const CHROME_LOCK = 0x6f6368726f6d;

/** Names the company's module, or takes it away. A new version stays off where the company switched the last one off. */
export async function setChrome(tx: Tx, path: string | null): Promise<CompanyChrome | null> {
  await lockForTenant(tx, CHROME_LOCK);
  if (path === null) {
    await tx.delete(tenantSetting).where(eq(tenantSetting.key, CHROME_KEY));
    return null;
  }
  const chrome = { path, on: (await getChrome(tx))?.on ?? true };
  await setTenantSetting(tx, CHROME_KEY, chrome);
  return chrome;
}

/** Null when the company has none to switch. */
export async function switchChrome(tx: Tx, on: boolean): Promise<CompanyChrome | null> {
  await lockForTenant(tx, CHROME_LOCK);
  const was = await getChrome(tx);
  if (!was) return null;
  const chrome = { ...was, on };
  if (was.on !== on) await setTenantSetting(tx, CHROME_KEY, chrome);
  return chrome;
}
