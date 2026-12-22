import { and, asc, eq, gt, gte, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { loadTracking, type TrackingUpdateType, trackingLink, trackingUpdate } from "../db/schema/index.js";
import { type Brand, getBrand } from "../email/brand.js";
import { renderEmail } from "../email/render.js";
import { emailAvailable, emailDomain } from "../email/send.js";
import { queueEmail } from "../email/store.js";
import { findLoad } from "../loads/store.js";
import { type LinkRow, lifetime, linkState, loadFacts } from "./store.js";
import type { TickDeps, UpdateDetail } from "./updates.js";
import { positionFor, type TrackingPosition } from "./view.js";

// Email updates (decisions B13, B14, B16): each active email link whose holder
// has not unsubscribed gets the load's updates past the last one it was sent,
// at most one message every ten minutes (updates in between are combined),
// and, when it asked for one, the truck's position every two or four hours.

export const EMAIL_EVERY_MS = 10 * 60_000;
// Email recipients get every type but position unless they choose (B13).
export const EMAIL_DEFAULT_TYPES: readonly TrackingUpdateType[] = [
  "dispatched",
  "arrived",
  "departed",
  "eta_changed",
  "check_call",
  "delivered",
  "cancelled",
];

const CHECK_WORDS: Record<string, string> = {
  en_route: "en route",
  at_stop: "at a stop",
  delayed: "delayed",
  issue: "reporting an issue",
  other: "checking in",
};

const when = (iso: string | null | undefined, zone: string) =>
  iso
    ? new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      }).format(new Date(iso))
    : "";

// One update in words, and a short form for a subject line.
export function describe(type: TrackingUpdateType, d: UpdateDetail): { line: string; short: string } {
  const place = d.stop ? `${d.stop.city}, ${d.stop.state}` : "";
  const zone = d.stop?.timezone ?? "UTC";
  switch (type) {
    case "dispatched":
      return { line: "The load was dispatched.", short: "dispatched" };
    case "arrived":
      return {
        line: `Arrived at ${d.stop?.name} in ${place}, ${when(d.at, zone)}.`,
        short: `arrived at ${place}`,
      };
    case "departed":
      return {
        line: `Departed ${d.stop?.name} in ${place}, ${when(d.at, zone)}.`,
        short: `departed ${place}`,
      };
    case "eta_changed":
      return {
        line: `New ETA at ${d.stop?.name} in ${place}: ${when(d.eta, zone)}.`,
        short: `new ETA at ${place}`,
      };
    case "check_call": {
      const words = CHECK_WORDS[d.checkCall?.status ?? "other"] ?? "checking in";
      const why = d.checkCall?.delayReason ? ` (${d.checkCall.delayReason.replace(/_/g, " ")})` : "";
      return { line: `The driver reported the load ${words}${why}.`, short: words };
    }
    case "delivered":
      return { line: "The load was delivered.", short: "delivered" };
    case "cancelled":
      return { line: "The load was cancelled.", short: "cancelled" };
    case "position":
      return { line: "Position update.", short: "position update" };
  }
}

function compose(
  brand: Brand,
  loadNumber: string,
  ref: string | null,
  items: Array<{ type: TrackingUpdateType; detail: UpdateDetail }>,
  pos: TrackingPosition | null,
  url: string,
  to: string,
) {
  const name = `Load ${loadNumber}${ref ? ` (ref ${ref})` : ""}`;
  const lines = items.map((i) => describe(i.type, i.detail).line);
  if (pos) {
    const point = `${pos.lat.toFixed(pos.precise ? 5 : 2)}, ${pos.lng.toFixed(pos.precise ? 5 : 2)}`;
    lines.push(
      pos.near
        ? `Last known position: near ${pos.near} (${pos.precise ? "" : "about "}${point}).`
        : `Last known position${pos.precise ? "" : " (near)"}: ${point}.`,
    );
  }
  const first = items[0];
  const subject =
    items.length === 1 && first
      ? `${name} ${describe(first.type, first.detail).short}`
      : items.length > 1
        ? `${name}: ${items.length} updates`
        : `${name}: position update`;
  const r = renderEmail(brand, {
    preheader: lines[0] ?? subject,
    heading: name,
    paragraphs: lines,
    action: { label: "Track this load", url },
    footer: [`Sent by ${brand.name} to ${to}.`, `To stop email about this load: ${url}/unsubscribe`],
  });
  return { subject, ...r };
}

export async function sendEmailUpdates(db: Db, deps: TickDeps, now = new Date()): Promise<void> {
  if (!(await emailAvailable(db, deps.config))) return;
  const links = await db
    .select({ link: trackingLink })
    .from(trackingLink)
    .innerJoin(loadTracking, eq(loadTracking.loadId, trackingLink.loadId))
    .where(
      and(
        eq(trackingLink.kind, "email"),
        isNull(trackingLink.revokedAt),
        isNull(trackingLink.unsubscribedAt),
        // A page sign-up waiting for its holder to confirm gets nothing.
        isNull(trackingLink.confirmHash),
        eq(loadTracking.enabled, true),
      ),
    );
  if (!links.length) return;
  const brand = await getBrand(db);
  const life = await lifetime(db);
  for (const { link } of links) {
    if (link.lastUpdateEmailAt && now.getTime() - link.lastUpdateEmailAt.getTime() < EMAIL_EVERY_MS) continue;
    await sendOne(db, deps, link, brand, life, now);
  }
}

async function sendOne(
  db: Db,
  deps: TickDeps,
  link: LinkRow,
  brand: Brand,
  life: Awaited<ReturnType<typeof lifetime>>,
  now: Date,
) {
  const facts = await loadFacts(db, link.loadId);
  // A cancelled load's links are expired, but its holders still hear that.
  if (!facts) return;
  const state = linkState(link, { ...facts, cancelled: false }, life, now);
  if (state !== "active") return;
  const pending = await db
    .select()
    .from(trackingUpdate)
    .where(
      and(
        eq(trackingUpdate.loadId, link.loadId),
        gt(trackingUpdate.id, link.updatesThrough ?? 0),
        gte(trackingUpdate.createdAt, link.createdAt),
      ),
    )
    .orderBy(asc(trackingUpdate.id));
  const types = (link.updateTypes as TrackingUpdateType[] | null) ?? EMAIL_DEFAULT_TYPES;
  const items = pending.filter((u) => types.includes(u.type));
  const record = await findLoad(db, link.loadId);
  if (!record) return;
  let pos: TrackingPosition | null = null;
  if (link.positionMinutes) {
    const due =
      !link.lastPositionAt || now.getTime() - link.lastPositionAt.getTime() >= link.positionMinutes * 60_000;
    if (due) {
      const [sw] = await db.select().from(loadTracking).where(eq(loadTracking.loadId, link.loadId));
      const p = await positionFor(db, record, sw?.precise ?? false, now);
      if (p && (!link.lastPositionAt || Date.parse(p.recordedAt) > link.lastPositionAt.getTime())) pos = p;
    }
  }
  const through = pending.at(-1)?.id ?? link.updatesThrough;
  if (!items.length && !pos) {
    // Nothing this holder wants: skip past what it does not.
    if (through !== link.updatesThrough)
      await db.update(trackingLink).set({ updatesThrough: through }).where(eq(trackingLink.id, link.id));
    return;
  }
  const url = `${deps.config.publicBaseUrl}/track/${link.token}`;
  const to = link.email as string;
  const m = compose(
    brand,
    record.loadNumber,
    record.customerRef,
    items.map((u) => ({ type: u.type, detail: u.detail as UpdateDetail })),
    pos,
    url,
    to,
  );
  await db.transaction(async (tx) => {
    // Written only if the link is as read: a second tick never sends twice.
    const moved = await tx
      .update(trackingLink)
      .set({
        updatesThrough: through,
        lastUpdateEmailAt: now,
        ...(pos ? { lastPositionAt: new Date(pos.recordedAt) } : {}),
      })
      .where(
        and(
          eq(trackingLink.id, link.id),
          link.updatesThrough === null
            ? isNull(trackingLink.updatesThrough)
            : eq(trackingLink.updatesThrough, link.updatesThrough),
        ),
      )
      .returning({ id: trackingLink.id });
    if (!moved.length) return;
    await queueEmail(
      tx,
      {
        to,
        purpose: "tracking.update",
        subject: m.subject,
        text: m.text,
        html: m.html,
        attachments: m.usesLogo ? [{ kind: "brand-logo", cid: "logo" }] : [],
        headers: {
          "List-Unsubscribe": `<${url}/unsubscribe>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
        related: { kind: "load", id: link.loadId },
      },
      emailDomain(deps.config),
    );
  });
  deps.wake?.();
}
