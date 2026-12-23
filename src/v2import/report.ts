import { table } from "../cli/output.js";
import { type Imported, type Person, ROUNDING } from "./apply.js";
import type { Issue, Severity } from "./plan.js";
import { V2_TABLES, type V2Export } from "./read.js";

const HEADINGS: Record<Severity, string> = {
  check: "Look at these",
  changed: "Imported, but not as v2 had them",
  kept_aside: "No place in v3 (kept with the original record only)",
};
const EXAMPLES = 5;
const dollars = (n: number) => n.toFixed(2);

// Always true of a v2 import, whatever is in it.
const NEVER_MOVED = [
  "Passwords, PINs, passkeys, API keys and connected apps: everyone gets a new v3 account.",
  "v2's AI summaries, its search index, average dwell times and miles per leg. The summaries stay with the original records.",
];
const KEPT_HISTORY =
  "v2's activity history as v3 events. It is kept, and comes with the company's own export.";
const SHOWN_HISTORY =
  "v2's activity history as v3 events. It is kept, and `olliefms v2 show <id>` prints it.";

// Quoted for a POSIX shell: names come from v2's data.
const quoted = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
export function accountCommand(p: Person): string {
  const base = (p.email?.split("@")[0] ?? p.name)
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ".")
    .replace(/^\.+|\.+$/g, "");
  return `olliefms user add --username ${base || "user"} --role ${p.role} --name ${quoted(p.name)}${p.email ? ` --email ${quoted(p.email)}` : ""}`;
}

// The API's words for what the command line calls --pay-from and the like.
export const forApi = (text: string) =>
  text
    .replaceAll(
      "--pay-from YYYY-MM-DD (that day and later), --pay-from all, or --pay-from none",
      "payFrom: a date (that day and later), all or none",
    )
    .replace(/--([a-z]+(?:-[a-z]+)*)/g, (_, option: string) =>
      option.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase()),
    );

function issueLines(issues: Issue[], severity: Severity, full: boolean): string[] {
  const groups = new Map<string, Issue[]>();
  for (const i of issues.filter((x) => x.severity === severity)) {
    groups.set(i.code, [...(groups.get(i.code) ?? []), i]);
  }
  const out: string[] = [];
  for (const [code, items] of groups) {
    out.push(`  ${code.replaceAll("_", " ")}: ${items.length}`);
    for (const i of full ? items : items.slice(0, EXAMPLES)) {
      out.push(`    ${i.record}: ${i.what}${full && i.v2Id ? ` [${i.v2Id}]` : ""}`);
    }
    if (!full && items.length > EXAMPLES) out.push(`    and ${items.length - EXAMPLES} more`);
  }
  return out;
}

export function reportLines(
  v2: V2Export,
  r: Imported,
  o: { dryRun: boolean; full: boolean; payFrom: string | null; external: boolean; api?: boolean },
): string[] {
  const words = o.api ? forApi : (text: string) => text;
  const out: string[] = [
    o.dryRun ? "TRIAL RUN: nothing was saved. This is what an import would do." : "The import is done.",
    "",
    "Records",
    ...table([
      ["  ", "in v2", "in v3"],
      ...V2_TABLES.filter((t) => t !== "events").map((t) => [
        `  ${t.replaceAll("_", " ")}`,
        String(v2.tables[t].length),
        t === "fleet_users"
          ? "see People"
          : String([...r.plan.origin.values()].filter((x) => x.table === t).length),
      ]),
    ]),
    `  Also made from them: ${r.counts.customer} customers, ${r.counts.invoice} invoices, ${r.counts.payment} payments, ${r.counts.settlement} driver statements`,
    ...(r.replaced ? [`  The earlier import was taken out first (${r.replaced} rows).`] : []),
    "",
    "Money, added up in v2 and again from what v3 holds",
    ...table([
      ["  ", "v2", "v3"],
      ...r.plan.totals.map((t) => [`  ${t.label}`, dollars(t.v2), dollars(t.v3)]),
    ]),
  ];
  const pay = r.plan.unsettled;
  if (pay.length) {
    out.push(
      "",
      `Driver pay v2 never marked as paid: ${pay.length} items, ${dollars(pay.reduce((s, p) => s + p.amount, 0))}`,
      o.payFrom === null
        ? words("  An import needs --pay-from, to know which of these v3 still owes: a date, all, or none.")
        : `  ${words("--pay-from")} ${o.payFrom}: ${pay.filter((p) => o.payFrom === "all" || (o.payFrom !== "none" && p.on >= (o.payFrom as string))).length} go to v3 as still to be paid; the rest are marked as paid before v3.`,
      ...[...pay]
        .sort((a, b) => a.on.localeCompare(b.on))
        .slice(o.full ? 0 : -EXAMPLES)
        .map((p) => `    ${p.on}  ${p.driver}  ${p.label}  ${dollars(p.amount)}`),
    );
    if (!o.full && pay.length > EXAMPLES) out.push(`    (the latest ${EXAMPLES}; --report lists all)`);
  }
  const cents = r.payDifferences.filter((p) => p.why === ROUNDING).length;
  const differ = r.payDifferences
    .filter((p) => p.why !== ROUNDING)
    .sort((a, b) => Math.abs(b.v2 - (b.v3 ?? 0)) - Math.abs(a.v2 - (a.v3 ?? 0)));
  if (differ.length || cents) {
    out.push(
      "",
      `Trips still to be paid that v3 works out differently: ${differ.length}${cents ? `, and ${cents} by a few cents, from rounding` : ""}. Check them before approving a statement.`,
      ...differ
        .slice(0, o.full ? undefined : EXAMPLES)
        .map(
          (p) =>
            `    trip ${p.tripNumber}: v2 ${dollars(p.v2)}, v3 ${p.v3 === null ? "cannot tell yet" : dollars(p.v3)} (${p.why})`,
        ),
    );
  }
  const unbilled = r.plan.unbilled;
  if (unbilled.length) {
    out.push(
      "",
      `Never marked as billed in v2: ${unbilled.length} loads, ${dollars(unbilled.reduce((s, l) => s + l.amount, 0))}`,
      "  v3 will ask for them to be invoiced. Mark in v2 those that were billed, and export again.",
      ...(o.full ? unbilled : unbilled.slice(0, EXAMPLES)).map(
        (l) => `    ${l.label}  ${l.customer}  ${dollars(l.amount)}`,
      ),
    );
  }
  for (const s of ["check", "changed", "kept_aside"] as const) {
    const lines = issueLines(r.plan.issues, s, o.full);
    if (lines.length) out.push("", HEADINGS[s], ...lines);
  }
  if (v2.unknownTables.length)
    out.push("", `v2 tables this tool does not know, not exported: ${v2.unknownTables.join(", ")}`);
  if (o.full) {
    const loads = new Map<string, number>();
    for (const l of r.plan.rows.load) loads.set(l.customerId, (loads.get(l.customerId) ?? 0) + 1);
    out.push(
      "",
      words("Customers, and how many loads each has. To join some, list them in a --customer-map"),
      ...r.plan.rows.customer
        .map((c) => ({ name: c.name, n: loads.get(c.id as string) ?? 0 }))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((c) => `  ${c.name}: ${c.n}`),
    );
  }
  out.push(
    "",
    "Never moved",
    ...NEVER_MOVED.map((n) => `  ${n}`),
    `  ${o.api ? KEPT_HISTORY : SHOWN_HISTORY}`,
  );
  const without = r.people.filter((p) => !p.matched);
  if (without.length) {
    out.push("", `People without a v3 account: ${without.length}`);
    if (o.external || o.api) {
      out.push(
        o.external
          ? "  Accounts are kept at your identity provider: add them there."
          : "  Add an account for each, with this role:",
      );
      for (const p of without) out.push(`    ${p.name}${p.email ? ` <${p.email}>` : ""}: ${p.role}`);
    } else {
      for (const p of without) {
        out.push(`    ${accountCommand(p)}`);
        if (p.extraScopes.length) out.push(`      had extra permissions in v2: ${p.extraScopes.join(", ")}`);
      }
    }
    out.push("  Then link each driver's record to their account, so they see their own trips.");
  }
  return out;
}
