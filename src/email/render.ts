import { type Brand, brandPalette } from "./brand.js";

// Markup for email and the public pages, from one Brand value (decision B18).
// Every interpolated value is escaped; templates are named, so a tenant's own
// templates and colours can later replace these one name at a time.

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (ch) => ESCAPES[ch] ?? ch);

// Raw markup that one of the templates built: not escaped again.
export class Markup {
  constructor(readonly value: string) {}
  toString() {
    return this.value;
  }
}

type Part = string | number | Markup | null | undefined | false | ReadonlyArray<Part>;

const piece = (v: Part): string => {
  if (v === null || v === undefined || v === false) return "";
  if (v instanceof Markup) return v.value;
  if (Array.isArray(v)) return v.map(piece).join("");
  return escapeHtml(String(v));
};

// The tagged template every page and email body goes through.
export function html(strings: TemplateStringsArray, ...values: Part[]): Markup {
  let out = strings[0] ?? "";
  values.forEach((v, i) => {
    out += piece(v) + (strings[i + 1] ?? "");
  });
  return new Markup(out);
}

// The colours a page or email uses. Built-in defaults now; a tenant's colour
// scheme later replaces these (decision B18).
export const DEFAULT_COLORS = {
  text: "#1f2933",
  muted: "#616e7c",
  button: "#1f5fbf",
  background: "#ffffff",
  panel: "#f5f7fa",
  border: "#d9e2ec",
  onButton: "#ffffff",
  link: "#1f5fbf",
  // How a load is doing.
  soft: "#1f5fbf",
  onSoft: "#ffffff",
} as const;
export type Colors = Record<keyof typeof DEFAULT_COLORS, string>;

// A company's own, always the light ones: mail apps and paper don't say which
// they are, and its logo is made for white.
export function colorsOf(brand: Pick<Brand, "mainColor" | "menuColor">): Colors {
  const p = brandPalette(brand)?.light;
  if (!p) return DEFAULT_COLORS;
  return {
    text: p.text,
    muted: p.textMuted,
    button: p.button,
    background: p.surface,
    panel: p.background,
    border: p.border,
    onButton: p.onButton,
    link: p.link,
    soft: p.accentSoft,
    onSoft: p.text,
  };
}

export type EmailContent = {
  // A short line before the body (the preview many mail apps show).
  preheader?: string;
  heading: string;
  paragraphs: string[];
  action?: { label: string; url: string };
  // Small print at the foot: why they got it, how to stop it.
  footer: string[];
};

// The one email layout, as HTML and plain text. The logo, when the brand has
// one, is an inline attachment named cid:logo, so it shows without loading
// remote images.
export function renderEmail(
  brand: Brand,
  c: EmailContent,
  colors: Colors = colorsOf(brand),
): { html: string; text: string; usesLogo: boolean } {
  const usesLogo = brand.logo !== null;
  const logoHeight = brand.logo ? Math.min(48, brand.logo.height) : 0;
  const body = html`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${c.heading}</title></head>
<body style="margin:0;padding:0;background:${colors.panel};color:${colors.text};font-family:Arial,Helvetica,sans-serif">
${c.preheader ? html`<div style="display:none;max-height:0;overflow:hidden">${c.preheader}</div>` : ""}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${colors.panel}"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:${colors.background};border:1px solid ${colors.border};border-radius:6px">
<tr><td style="padding:20px 24px;border-bottom:1px solid ${colors.border}">${
    usesLogo
      ? html`<img src="cid:logo" alt="${brand.name}" height="${logoHeight}" style="height:${logoHeight}px;width:auto;border:0">`
      : html`<strong style="font-size:18px">${brand.name}</strong>`
  }</td></tr>
<tr><td style="padding:24px">
<h1 style="margin:0 0 16px;font-size:20px;line-height:1.3">${c.heading}</h1>
${c.paragraphs.map((p) => html`<p style="margin:0 0 12px;font-size:15px;line-height:1.5">${p}</p>`)}
${
  c.action
    ? html`<p style="margin:20px 0"><a href="${c.action.url}" style="display:inline-block;background:${colors.button};color:${colors.onButton};text-decoration:none;padding:10px 18px;border-radius:4px;font-size:15px">${c.action.label}</a></p>
<p style="margin:0 0 12px;font-size:12px;color:${colors.muted};word-break:break-all">${c.action.url}</p>`
    : ""
}
</td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid ${colors.border};font-size:12px;line-height:1.5;color:${colors.muted}">
${c.footer.map((f) => html`<p style="margin:0 0 6px">${f}</p>`)}
</td></tr>
</table></td></tr></table>
</body></html>`;
  const text = [
    brand.name,
    "",
    c.heading,
    "",
    ...c.paragraphs.flatMap((p) => [p, ""]),
    ...(c.action ? [`${c.action.label}: ${c.action.url}`, ""] : []),
    "--",
    ...c.footer,
  ].join("\n");
  return { html: body.value, text, usesLogo };
}
