import { and, eq, gt, isNotNull } from "drizzle-orm";
import { UNSAFE_NAME } from "../../cli/args.js";
import type { Db, Tx } from "../../db/client.js";
import { session as sessionTable } from "../../db/schema/auth.js";
import {
  type CompanyApp,
  companySessionApps,
  companySignIn,
  companySignInAttempt,
} from "../../db/schema/companySignIn.js";
import { idpNow } from "../idpClock.js";
import { lockCompanySignIn } from "./store.js";

// The apps a person has at the company, as its provider lists them at a sign-in
// (CS19 to CS22, docs/design/company-sign-in.md). Kept with that sign-in's
// session and gone with it. Links only: nothing here lets anybody in anywhere.

export const APPS_MAX = 30;
export const APP_NAME_MAX = 40;
export const APP_URL_MAX = 2000;
export const APP_ICON_MAX = 6000;

// PNG and WebP only: an SVG is a document that can hold scripts.
const ICON = /^data:image\/(?:png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const LONE_SURROGATE = /\p{Cs}/u;

function nameOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  if (!name || [...name].length > APP_NAME_MAX) return null;
  return UNSAFE_NAME.test(name) || LONE_SURROGATE.test(name) ? null : name;
}

function linkOf(value: unknown): string | null {
  if (typeof value !== "string" || value.length > APP_URL_MAX || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.href.length > APP_URL_MAX) return null;
  return url.href;
}

// The claim as it is kept: what can't be used is left out, and never fails a
// sign-in. Null: no list was sent.
export function appsFrom(claim: unknown): CompanyApp[] | null {
  if (!Array.isArray(claim)) return null;
  const apps = new Map<string, CompanyApp>();
  for (const entry of claim as unknown[]) {
    if (apps.size === APPS_MAX) break;
    if (entry === null || typeof entry !== "object") continue;
    const { name: rawName, url: rawUrl, icon } = entry as Record<string, unknown>;
    const name = nameOf(rawName);
    const url = linkOf(rawUrl);
    if (name === null || url === null || apps.has(url)) continue;
    const usable = typeof icon === "string" && icon.length <= APP_ICON_MAX && ICON.test(icon);
    apps.set(url, { name, url, icon: usable ? icon : null });
  }
  return [...apps.values()];
}

// Kept with the session just made. Not when the company changed its provider or
// stopped asking meanwhile, nor when the session has already been ended.
export async function keepApps(
  db: Db,
  sessionId: string,
  sent: { configId: string; apps: CompanyApp[] | null },
): Promise<void> {
  const { apps, configId } = sent;
  if (apps === null) return;
  await db.transaction(
    async (tx) => {
      const server = await lockCompanySignIn(tx, "share");
      if (server?.configId !== configId || server.appsScope === null) return;
      const [live] = await tx
        .select({ id: sessionTable.id })
        .from(sessionTable)
        .where(eq(sessionTable.id, sessionId))
        .for("key share");
      if (live) await tx.insert(companySessionApps).values({ sessionId, configId, apps });
    },
    { isolationLevel: "read committed" },
  );
}

// Every list, on its way or kept, when the company stops asking or changes or
// removes its provider.
export async function forgetApps(tx: Tx): Promise<void> {
  await tx.delete(companySessionApps);
  await tx.update(companySignInAttempt).set({ apps: null, appsAsked: false });
}

// The list of the sign-in a token came from, while that lasts and the company
// still asks the same provider for one.
export async function appsOfSession(
  db: Db,
  of: { sessionId: string; userId: string },
): Promise<CompanyApp[] | null> {
  const [row] = await db
    .select({ apps: companySessionApps.apps })
    .from(companySessionApps)
    .innerJoin(sessionTable, eq(sessionTable.id, companySessionApps.sessionId))
    .innerJoin(companySignIn, eq(companySignIn.configId, companySessionApps.configId))
    .where(
      and(
        eq(sessionTable.id, of.sessionId),
        eq(sessionTable.userId, of.userId),
        gt(sessionTable.expiresAt, idpNow()),
        eq(companySignIn.enabled, true),
        isNotNull(companySignIn.appsScope),
      ),
    );
  return row?.apps ?? null;
}
