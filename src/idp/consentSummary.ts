import { SCOPE, type Scope } from "../core/auth/public.js";

// What a program is asking for, in a few plain words, for the consent page: short
// enough to be read. What could do lasting harm always has a line of its own; the
// everyday rest may be cut to examples (inBrief), as the page lists every scope
// too, folded.

export type ConsentSummary = {
  // Each a line: "Manage people and their sign-ins".
  far: readonly string[];
  // Everyday records.
  change: readonly string[];
  remove: readonly string[];
  see: readonly string[];
};

type Area = { all: string; own?: string };

const TRIPS: Area = { all: "trips", own: "your own trips" };
const MONEY: Area = { all: "money records", own: "your own expenses" };
const PAY: Area = { all: "driver pay", own: "your own pay" };
const LOCATIONS: Area = { all: "live locations", own: "your truck's location" };
const BOOKS: Area = { all: "the books (driver pay included)" };
const YOU: Area = { all: "your own account" };
const COMPANY: Area = { all: "company settings" };
const FACILITIES: Area = { all: "facilities" };
const MODULES: Area = {
  all: "features added to this server",
  own: "your part of features added to this server",
};

// By the scope's resource, in the order they are named. A name says what a person
// would mind: licenses and live locations, not "compliance" and "trips".
const AREAS: ReadonlyMap<string, Area> = new Map([
  ["trips", TRIPS],
  ["stops", TRIPS],
  ["check-calls", TRIPS],
  ["positions", LOCATIONS],
  ["loads", { all: "loads", own: "the loads on your trips" }],
  ["customers", { all: "customers" }],
  ["facilities", FACILITIES],
  ["terminals", FACILITIES],
  ["assets", { all: "trucks, trailers", own: "your truck" }],
  ["drivers", { all: "drivers" }],
  ["hos", { all: "hours of service", own: "your own hours of service" }],
  ["scale-tickets", { all: "scale tickets", own: "your own scale tickets" }],
  ["maintenance", { all: "maintenance", own: "your truck's maintenance" }],
  ["compliance", { all: "permits, insurance, drivers' licenses" }],
  ["ifta", { all: "fuel tax" }],
  ["blobs", { all: "documents", own: "your own documents" }],
  ["devices", { all: "truck tablets" }],
  ["rates", MONEY],
  ["revenue-settlements", MONEY],
  ["expenses", MONEY],
  ["accounting", BOOKS],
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

// What could do lasting harm: administration, credentials and sendings that
// outlive the grant, every record at once, and money.
const MONEY_PARTS: ReadonlyArray<readonly [string, readonly Scope[]]> = [
  ["load rates", [SCOPE.ratesWrite]],
  ["invoices", [SCOPE.loadsInvoice]],
  ["payments", [SCOPE.revenueSettlementsWrite]],
  ["expenses", [SCOPE.expensesWrite, SCOPE.expensesReview]],
  ["the books", [SCOPE.accountingWrite]],
];
const MONEY_NAMED = 3;
const ALL_MONEY = "Change money records";

const LINES: ReadonlyArray<readonly [string, readonly Scope[]]> = [
  ["Add and suspend companies on this server", [SCOPE.instanceWrite, SCOPE.instanceProvision]],
  ["See how companies on this server are set up", [SCOPE.instanceSupport]],
  ["Run the company: settings, owners, connected programs", [SCOPE.systemAdmin]],
  ["Manage people and their sign-ins", [SCOPE.usersWrite]],
  ["Download all records", [SCOPE.companyExport]],
  ["Replace all records", [SCOPE.companyImport]],
  ["Set driver pay", [SCOPE.payWrite]],
  ["Approve and pay drivers' statements", [SCOPE.driverSettlementsWrite]],
  ["Pair truck tablets, which stay paired", [SCOPE.devicesWrite]],
  ["Send your notifications elsewhere", [SCOPE.webhooksWrite]],
];
// Two held together read as one line.
const TOGETHER: ReadonlyArray<readonly [string, string, string]> = [
  ["Download all records", "Replace all records", "Download or replace all records"],
  ["Set driver pay", "Approve and pay drivers' statements", "Set driver pay and pay drivers"],
];

const FAR_SCOPES: ReadonlySet<string> = new Set([...LINES, ...MONEY_PARTS].flatMap(([, of]) => of));

// Whoever may change these sees them, and the line says so well enough. Not
// loads beside invoices, nor the books' readings beside another money line.
const SEEN_WITH_LINE: ReadonlySet<string> = new Set([
  SCOPE.usersWrite,
  SCOPE.devicesWrite,
  SCOPE.webhooksWrite,
  SCOPE.payWrite,
  SCOPE.driverSettlementsWrite,
  SCOPE.ratesWrite,
  SCOPE.revenueSettlementsWrite,
  SCOPE.expensesWrite,
]);

// "a", "a and b", "a, b and c".
export const inWords = (items: readonly string[]): string =>
  items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

export const reachesFar = (scope: string): boolean => scope === "offline_access" || FAR_SCOPES.has(scope);

function farLines(held: ReadonlySet<string>): string[] {
  const holds = ([, of]: readonly [string, readonly Scope[]]) => of.some((scope) => held.has(scope));
  let lines = LINES.filter(holds).map(([line]) => line);
  for (const [first, second, both] of TOGETHER) {
    if (!lines.includes(first) || !lines.includes(second)) continue;
    lines = lines.filter((line) => line !== second).map((line) => (line === first ? both : line));
  }
  const money = MONEY_PARTS.filter(holds).map(([part]) => part);
  if (money.length) lines.push(money.length > MONEY_NAMED ? ALL_MONEY : `Change ${inWords(money)}`);
  return lines;
}

// scopes: without the deployment's prefix.
export function summarize(scopes: readonly string[]): ConsentSummary {
  const seenWithLine = new Set(scopes.filter((s) => SEEN_WITH_LINE.has(s)).map((s) => s.split(":")[0]));
  const order = [...AREAS.keys()];
  const change = new Set<string>();
  const remove = new Set<string>();
  const see = new Set<string>();
  const everyday = scopes
    .filter((scope) => scope !== "openid" && scope !== "offline_access" && !FAR_SCOPES.has(scope))
    .map((scope) => {
      const [resource = "", action, self] = scope.split(":");
      const area = AREAS.get(resource) ?? MODULES;
      const at = AREAS.has(resource) ? order.indexOf(resource) : order.length;
      return { scope, resource, area, at, action, own: self === "self" };
    })
    .sort((a, b) => a.at - b.at);
  for (const { scope, resource, area, action, own } of everyday) {
    const name = own ? (area.own ?? area.all) : area.all;
    if (scope === SCOPE.expensesDelete) {
      if (!scopes.includes(SCOPE.expensesWrite)) remove.add("expenses nobody has reviewed");
    }
    // A document is archived, not erased.
    else if (action === "delete" && scope !== SCOPE.blobsDelete) remove.add(name);
    // OpenID Connect's profile and email have no action, and only tell.
    else if (action !== undefined && action !== "read") change.add(name);
    else if (!seenWithLine.has(resource)) see.add(name);
  }
  // One's own goes without saying beside everyone's.
  for (const { all, own } of new Set(AREAS.values())) {
    if (!own) continue;
    if (change.has(all)) change.delete(own);
    if (change.has(all) || see.has(all)) see.delete(own);
  }
  if (scopes.includes(SCOPE.expensesWrite)) change.delete(MONEY.own ?? "");
  // Whoever changes any trip enters where its truck is, too.
  if (change.has(TRIPS.all)) change.delete(LOCATIONS.own ?? "");
  const far = farLines(new Set(scopes));
  // Said by two lines already.
  if (far.includes(ALL_MONEY) && scopes.includes(SCOPE.driverSettlementsWrite)) see.delete(BOOKS.all);
  return {
    far,
    change: [...change],
    remove: [...remove],
    see: [...see].filter((name) => !change.has(name)),
  };
}

// Longer lists than this are not read: three examples stand for them, and the
// page's full list has the rest.
const LISTED = 4;
const EXAMPLES: readonly string[] = [BOOKS.all, PAY.all, TRIPS.all, "loads", "drivers"];

function examples(names: readonly string[]): string {
  const known = EXAMPLES.filter((name) => names.includes(name));
  return inWords([...known, ...names.filter((name) => !known.includes(name))].slice(0, 3));
}

// The everyday records in part of a sentence, "It can ...", or null for none.
export function inBrief({ change, remove, see }: Pick<ConsentSummary, "change" | "remove" | "see">) {
  const some = remove.length > 0 && remove.every((name) => change.includes(name));
  // Said of what can only be seen, too: more than it holds, never less.
  if (change.length > LISTED) {
    return `see and change ${change.every((name) => name.startsWith("your ")) ? "" : "other "}records, such as ${examples(change)}${
      remove.length ? ", and delete some" : ""
    }`;
  }
  const parts = [
    ...(change.length ? [`change ${inWords(change)}${some ? ", and delete some of them" : ""}`] : []),
    ...(remove.length && !some ? [`delete ${inWords(remove)}`] : []),
    ...(see.length ? [`see ${see.length > LISTED ? `records such as ${examples(see)}` : inWords(see)}`] : []),
  ];
  return parts.length ? parts.join("; ") : null;
}
