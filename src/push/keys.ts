import * as webpush from "web-push";
import type { Db, Tx } from "../db/client.js";
import { getSetting, pushSubscription, setSetting, settings } from "../db/schema/index.js";

// The VAPID key pair this install signs push messages with (decision N9).
// Made on first use and kept in the settings table, so every instance signs
// with the same key; `olliefms push rotate-key` replaces it, after which every
// browser must subscribe again.
export type VapidKeys = { publicKey: string; privateKey: string };

const KEY = "vapid_keys";

export async function vapidKeys(db: Db): Promise<VapidKeys> {
  const found = await getSetting<VapidKeys>(db, KEY);
  if (found) return found;
  // Insert-if-absent: instances starting together agree on one pair.
  await db.insert(settings).values({ key: KEY, value: webpush.generateVAPIDKeys() }).onConflictDoNothing();
  const now = await getSetting<VapidKeys>(db, KEY);
  if (!now) throw new Error("vapid_keys is missing after seeding");
  return now;
}

// A new pair. Existing subscriptions were made for the old public key and are
// dropped: push services refuse messages signed with another key.
export async function rotateVapidKeys(tx: Tx): Promise<{ keys: VapidKeys; dropped: number }> {
  const fresh = webpush.generateVAPIDKeys();
  await setSetting(tx, KEY, fresh);
  const gone = await tx.delete(pushSubscription).returning({ id: pushSubscription.id });
  return { keys: fresh, dropped: gone.length };
}

// Whether a subscription's endpoint is one of the allowed push services: an
// https URL whose host is listed, or matches a listed *.suffix.
export function pushEndpointAllowed(endpoint: string, hosts: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  return hosts.some((h) =>
    h.startsWith("*.") ? host.endsWith(h.slice(1)) && host.length > h.length - 1 : host === h,
  );
}
