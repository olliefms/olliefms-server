import { SCOPE, type Scope } from "../core/auth/public.js";

// What a program is asking for, in a few plain words, for the consent page: short
// enough that a person reads it and that Allow and Deny are in view beside it on
// a phone. The page lists every scope too, folded, so this must name everything
// the list holds, and give what could do lasting harm a line of its own.

export type ConsentSummary = {
  // Each a line: "Manage people and their sign-ins".
  far: readonly string[];
  // Everyday records: to change (and delete), and to look at only.
  change: readonly string[];
  deletes: boolean;
  see: readonly string[];
};

type Area = { all: string; own?: string };

const TRIPS: Area = { all: "trips", own: "your own trips" };
const MONEY: Area = { all: "money records", own: "your own expenses" };
const PAY: Area = { all: "driver pay", own: "your own pay" };
const YOU: Area = { all: "your own account" };
const COMPANY: Area = { all: "company settings" };
const FACILITIES: Area = { all: "facilities" };
const MODULES: Area = {
  all: "features added to this server",
  own: "your part of features added to this server",
};

// By the scope's resource, in the order they are named.
const AREAS: ReadonlyMap<string, Area> = new Map([
  ["trips", TRIPS],
  ["stops", TRIPS],
  ["check-calls", TRIPS],
  ["positions", TRIPS],
  ["scale-tickets", TRIPS],
  ["loads", { all: "loads", own: "the loads on your trips" }],
  ["customers", { all: "customers" }],
  ["facilities", FACILITIES],
  ["terminals", FACILITIES],
  ["assets", { all: "trucks", own: "your truck" }],
  ["drivers", { all: "drivers" }],
  ["hos", { all: "hours", own: "your own hours" }],
  ["maintenance", { all: "maintenance", own: "your truck's maintenance" }],
  ["compliance", { all: "permits" }],
  ["ifta", { all: "fuel tax" }],
  ["blobs", { all: "documents", own: "your own documents" }],
  ["devices", { all: "tablets" }],
  ["rates", MONEY],
  ["revenue-settlements", MONEY],
  ["accounting", MONEY],
  ["expenses", MONEY],
  ["pay", PAY],
  ["driver-settlements", PAY],
  ["users", { all: "who has an account" }],
  ["webhooks", { all: "your webhooks" }],
  ["me", YOU],
  ["notifications", YOU],
  ["profile", YOU],
  ["email", YOU],
  ["instance", { all: "the companies on this server" }],
  ["system", COMPANY],
  ["company", COMPANY],
  ["events", { all: "the change history" }],
]);

// What could do lasting harm. Money's parts are named while they are few.
const MONEY_PARTS: ReadonlyArray<readonly [string, readonly Scope[]]> = [
  ["load rates", [SCOPE.ratesWrite]],
  ["invoices", [SCOPE.loadsInvoice]],
  ["payments", [SCOPE.revenueSettlementsWrite]],
  ["expenses", [SCOPE.expensesWrite, SCOPE.expensesReview, SCOPE.expensesDelete]],
  ["the books", [SCOPE.accountingWrite]],
  ["driver pay", [SCOPE.payWrite, SCOPE.driverSettlementsWrite]],
];
const MONEY_NAMED = 3;

const FAR_SCOPES: ReadonlySet<string> = new Set([
  SCOPE.instanceWrite,
  SCOPE.systemAdmin,
  SCOPE.usersWrite,
  SCOPE.companyExport,
  SCOPE.companyImport,
  ...MONEY_PARTS.flatMap(([, of]) => of),
]);

function farLines(held: ReadonlySet<string>): string[] {
  const lines: string[] = [];
  if (held.has(SCOPE.instanceWrite)) lines.push("Add and suspend companies on this server");
  if (held.has(SCOPE.systemAdmin)) lines.push("Change company settings and owners");
  if (held.has(SCOPE.usersWrite)) lines.push("Manage people and their sign-ins");
  const [out, into] = [held.has(SCOPE.companyExport), held.has(SCOPE.companyImport)];
  if (out || into) lines.push(`${out ? (into ? "Download or replace" : "Download") : "Replace"} all records`);
  const money = MONEY_PARTS.filter(([, of]) => of.some((scope) => held.has(scope))).map(([text]) => text);
  if (money.length > MONEY_NAMED) {
    lines.push(`Change money records${money.includes("driver pay") ? " and driver pay" : ""}`);
  } else if (money.length) lines.push(`Change ${inWords(money)}`);
  return lines;
}

// "a", "a and b", "a, b and c".
export const inWords = (items: readonly string[]): string =>
  items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

export const reachesFar = (scope: string): boolean => scope === "offline_access" || FAR_SCOPES.has(scope);

// scopes: without the deployment's prefix.
export function summarize(scopes: readonly string[]): ConsentSummary {
  const farResources = new Set(scopes.filter((s) => FAR_SCOPES.has(s)).map((s) => s.split(":")[0]));
  const order = [...AREAS.keys()];
  const change = new Set<string>();
  const see = new Set<string>();
  const everyones = new Set<Area>();
  let deletes = false;
  const everyday = scopes
    .filter((scope) => scope !== "openid" && scope !== "offline_access" && !FAR_SCOPES.has(scope))
    .map((scope) => {
      const [resource = "", action, self] = scope.split(":");
      const area = AREAS.get(resource) ?? MODULES;
      const at = AREAS.has(resource) ? order.indexOf(resource) : order.length;
      // OpenID Connect's profile and email have no action, and only tell.
      return {
        resource,
        area,
        at,
        own: self === "self",
        reads: action === undefined || action === "read",
        action,
      };
    })
    .sort((a, b) => a.at - b.at);
  for (const { area, own } of everyday) if (!own) everyones.add(area);
  for (const { resource, area, own, reads, action } of everyday) {
    // One's own goes without saying beside everyone's, once everyone's can be
    // changed; a change of one's own beside a look at everyone's is said.
    const name = own ? (area.own ?? area.all) : area.all;
    if (reads) {
      if (!farResources.has(resource) && !(own && everyones.has(area))) see.add(name);
    } else {
      change.add(name);
      if (action === "delete") deletes = true;
    }
  }
  for (const area of everyones) if (area.own && change.has(area.all)) change.delete(area.own);
  // Changing anyone's expenses covers one's own.
  if (farResources.has("expenses") && MONEY.own) for (const set of [change, see]) set.delete(MONEY.own);
  return {
    far: farLines(new Set(scopes)),
    change: [...change],
    deletes,
    see: [...see].filter((n) => !change.has(n)),
  };
}
