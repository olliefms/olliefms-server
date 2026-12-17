import { type Colors, DEFAULT_COLORS, html, Markup } from "../email/render.js";
import type { PausedView, TrackingStatus, TrackingStop, TrackingView } from "./view.js";

// The public tracking page (decision B10): server-rendered HTML with no
// script, refreshed by a meta tag every minute, styled with CSS variables from
// the tenant's colours (built-in defaults until colour schemes exist, B18).
// Every value goes through the escaping html tag. The headers that go with it
// (CSP, no-store, noindex, no-referrer) are set by src/tracking/routes.ts.

export const REFRESH_SECONDS = 60;

const STATUS_WORDS: Record<TrackingStatus, string> = {
  booked: "Booked",
  dispatched: "Dispatched",
  in_transit: "In transit",
  delivered: "Delivered",
  cancelled: "Cancelled",
};

const when = (iso: string | null, zone: string) => {
  if (!iso) return null;
  return new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(iso));
};

function style(colors: Colors) {
  return `:root{--text:${colors.text};--muted:${colors.muted};--accent:${colors.accent};--bg:${colors.background};--panel:${colors.panel};--border:${colors.border}}
*{box-sizing:border-box}body{margin:0;background:var(--panel);color:var(--text);font:16px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}
main{max-width:640px;margin:0 auto;padding:16px}header{display:flex;align-items:center;gap:12px;padding:8px 0 16px}
header img{max-height:48px;max-width:200px}header .name{font-weight:600;font-size:18px}
section{background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:16px;margin-bottom:12px}
h1{font-size:20px;margin:0 0 4px}.muted{color:var(--muted);font-size:14px}.status{display:inline-block;margin-top:8px;padding:2px 10px;border-radius:999px;background:var(--accent);color:var(--bg);font-weight:600;font-size:14px}
ol{list-style:none;margin:0;padding:0}li{padding:10px 0;border-top:1px solid var(--border)}li:first-child{border-top:0}
.kind{text-transform:uppercase;font-size:12px;letter-spacing:.04em;color:var(--muted)}dl{margin:4px 0 0;display:grid;grid-template-columns:auto 1fr;gap:2px 12px;font-size:14px}dt{color:var(--muted)}dd{margin:0}
footer{font-size:12px;color:var(--muted);text-align:center;padding:8px}`;
}

function shell(
  title: string,
  carrier: { name: string; logoUrl: string | null },
  body: Markup,
  refresh: boolean,
) {
  return html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
${refresh ? html`<meta http-equiv="refresh" content="${REFRESH_SECONDS}">` : ""}
<title>${title}</title><style>${STYLE}</style></head>
<body><main>
<header>${carrier.logoUrl ? html`<img src="${carrier.logoUrl}" alt="${carrier.name}">` : ""}<span class="name">${carrier.name}</span></header>
${body}
</main></body></html>`.value;
}

// The stylesheet, built from constants, never from input. The page's CSP
// allows it by its hash (src/tracking/routes.ts).
export const STYLE_TEXT = style(DEFAULT_COLORS);
const STYLE = new Markup(STYLE_TEXT);

function stopItem(s: TrackingStop) {
  const appt =
    s.appointment.kind === "to_schedule"
      ? "To be scheduled"
      : s.appointment.end
        ? `${when(s.appointment.start, s.timezone)} to ${when(s.appointment.end, s.timezone)}`
        : when(s.appointment.start, s.timezone);
  return html`<li><div class="kind">${s.type === "pickup" ? "Pickup" : "Delivery"}</div>
<div><strong>${s.name}</strong></div><div class="muted">${s.city}, ${s.state}</div>
<dl>${appt ? html`<dt>${s.appointment.kind === "fcfs" ? "Window" : "Appointment"}</dt><dd>${appt}</dd>` : ""}
${s.eta ? html`<dt>ETA</dt><dd>${when(s.eta, s.timezone)}</dd>` : ""}
${s.arrivedAt ? html`<dt>Arrived</dt><dd>${when(s.arrivedAt, s.timezone)}</dd>` : ""}
${s.departedAt ? html`<dt>Departed</dt><dd>${when(s.departedAt, s.timezone)}</dd>` : ""}</dl></li>`;
}

export function trackingPage(v: TrackingView): string {
  const title = `Load ${v.load.number}`;
  const pos = v.position;
  const body = html`<section><h1>${title}</h1>
${v.load.customerRef ? html`<div class="muted">Reference ${v.load.customerRef}</div>` : ""}
<div class="status">${STATUS_WORDS[v.status]}</div></section>
${
  pos
    ? html`<section><div class="kind">Last known position</div>
<div>${pos.precise ? "" : "Near "}${pos.lat.toFixed(pos.precise ? 5 : 2)}, ${pos.lng.toFixed(pos.precise ? 5 : 2)}</div>
<div class="muted">As of ${when(pos.recordedAt, "UTC")}</div></section>`
    : ""
}
<section><ol>${v.stops.map(stopItem)}</ol></section>
<footer>Updated ${when(v.generatedAt, "UTC")}. This page refreshes every minute.</footer>`;
  return shell(title, v.carrier, body, v.status !== "delivered" && v.status !== "cancelled");
}

export function pausedPage(v: PausedView): string {
  return shell(
    "Tracking paused",
    v.carrier,
    html`<section><h1>Tracking is paused</h1><p class="muted">${v.carrier.name} has paused tracking for this shipment. Check back later.</p></section>`,
    true,
  );
}

export function gonePage(carrier: { name: string; logoUrl: string | null } | null, why: "gone" | "unknown") {
  return shell(
    why === "gone" ? "Link expired" : "Link not found",
    carrier ?? { name: "Shipment tracking", logoUrl: null },
    html`<section><h1>${why === "gone" ? "This tracking link has expired" : "This tracking link is not valid"}</h1>
<p class="muted">Ask the carrier for a current link.</p></section>`,
    false,
  );
}

export function unsubscribePage(
  carrier: { name: string; logoUrl: string | null },
  done: boolean,
  action: string,
): string {
  return shell(
    "Email updates",
    carrier,
    done
      ? html`<section><h1>Unsubscribed</h1><p class="muted">You will get no more email about this shipment.</p></section>`
      : html`<section><h1>Stop email about this shipment?</h1>
<form method="post" action="${action}"><button type="submit">Unsubscribe</button></form></section>`,
    false,
  );
}
