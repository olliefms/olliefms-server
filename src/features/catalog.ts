// The features a company may switch off when they have no place in its business
// (docs/design/feature-switches.md, docs/STATE_MACHINES.md section 58). Pure:
// what there is, what needs what, and which routes belong to which. Whether one
// is off is src/features/store.ts's to say.

type Def = {
  // One line for whoever chooses.
  summary: string;
  // What it cannot work without: a feature is never on while one of these is off.
  needs?: readonly string[];
};

// In the order the settings list them. A feature added in a later release is on
// for everyone, like the rest.
export const FEATURES = {
  invoicing: { summary: "Invoices to customers: issuing, sending and marking them paid" },
  receivables: {
    summary: "Customer payments, adjustments, collection notes, aging and account statements",
    needs: ["invoicing"],
  },
  factoring: {
    summary: "Selling invoices to a factoring company: factors, schedules and what they hold",
    needs: ["receivables"],
  },
  carrier_statements: {
    summary: "Statements from a carrier you are leased to: what each load paid and what was taken off",
    needs: ["receivables", "expenses"],
  },
  expenses: { summary: "Fuel, tolls, repairs and other costs, and their approval" },
  driver_pay: {
    summary: "Driver pay statements, pay adjustments, recurring deductions, escrow, per diem and bonuses",
  },
  accounting: {
    summary: "The books: ledger, bills, bank accounts and financial reports. Its income is the invoices",
    needs: ["invoicing"],
  },
  ifta: {
    summary: "Quarterly fuel tax (IFTA) returns. Its fuel purchases are expenses",
    needs: ["expenses"],
  },
  maintenance: { summary: "Maintenance records, service programs and defects" },
  inspections: {
    summary: "Drivers' signed inspection reports (DVIR). What they find is repaired in maintenance",
    needs: ["maintenance"],
  },
  compliance: {
    summary:
      "Permits, filings, insurance records and leases to carriers. Driver licences, medical cards, registrations and annual " +
      "inspections are always watched",
  },
  hours_of_service: { summary: "Drivers' available hours and trip plans that keep to them" },
  scale_tickets: { summary: "Scale tickets and axle weight checks" },
  tracking: { summary: "Tracking links and updates for brokers and customers" },
  driver_tips: { summary: "Tips drivers leave each other about stops" },
} as const satisfies Record<string, Def>;

export type Feature = keyof typeof FEATURES;
export const FEATURE_NAMES = Object.keys(FEATURES) as Feature[];
export const isFeature = (name: string): name is Feature => Object.hasOwn(FEATURES, name);

export const needsOf = (f: Feature): readonly Feature[] =>
  ((FEATURES[f] as Def).needs ?? []) as readonly Feature[];
export const neededBy = (f: Feature): Feature[] => FEATURE_NAMES.filter((g) => needsOf(g).includes(f));

// ---- which routes are whose ----

// By path, the first that fits. `*` is one segment; a rule covers everything
// under its path. A route in none is the core's and is never switched off.
// test/unit/features.test.ts holds every operation to this list.
const ROUTES: ReadonlyArray<readonly [path: string, feature: Feature]> = [
  ["/v1/factors", "factoring"],
  ["/v1/factoring", "factoring"],
  ["/v1/customers/*/factoring", "factoring"],
  ["/v1/invoices/*/factoring", "factoring"],
  ["/v1/payments", "receivables"],
  ["/v1/carrier-statements", "carrier_statements"],
  ["/v1/receivables", "receivables"],
  ["/v1/invoices/*/payments", "receivables"],
  ["/v1/invoices/*/adjustments", "receivables"],
  ["/v1/invoices/*/collection-notes", "receivables"],
  ["/v1/customers/*/account", "receivables"],
  ["/v1/customers/*/statements", "receivables"],
  ["/v1/invoices", "invoicing"],
  ["/v1/expenses", "expenses"],
  ["/v1/driver-reimbursements", "expenses"],
  ["/v1/tolls", "expenses"],
  ["/v1/settlements", "driver_pay"],
  ["/v1/settings/minimum-pay", "driver_pay"],
  ["/v1/drivers/*/minimum-pay", "driver_pay"],
  ["/v1/pay-adjustments", "driver_pay"],
  ["/v1/pay-deductions", "driver_pay"],
  ["/v1/drivers/*/pay-deductions", "driver_pay"],
  ["/v1/escrow-accounts", "driver_pay"],
  ["/v1/drivers/*/escrow-accounts", "driver_pay"],
  ["/v1/settings/pay-schedule", "driver_pay"],
  ["/v1/settings/per-diem", "driver_pay"],
  ["/v1/pay-plans/*/per-diem", "driver_pay"],
  ["/v1/pay-plans/*/minimum-pay", "driver_pay"],
  ["/v1/terminals/*/per-diem", "driver_pay"],
  ["/v1/drivers/*/per-diem", "driver_pay"],
  ["/v1/drivers/*/days-away", "driver_pay"],
  ["/v1/bonus-programs", "driver_pay"],
  ["/v1/bonus-awards", "driver_pay"],
  ["/v1/drivers/*/bonuses", "driver_pay"],
  ["/v1/drivers/*/referral", "driver_pay"],
  ["/v1/trips/*/stops/*/bonus-excuses", "driver_pay"],
  ["/v1/accounting", "accounting"],
  ["/v1/ifta", "ifta"],
  ["/v1/maintenance/inspections", "inspections"],
  ["/v1/me/inspections", "inspections"],
  ["/v1/maintenance", "maintenance"],
  ["/v1/me/defects", "maintenance"],
  ["/v1/compliance", "compliance"],
  ["/v1/leases", "compliance"],
  ["/v1/customers/*/insurance-requirements", "compliance"],
  ["/v1/customers/*/insurance-check", "compliance"],
  ["/v1/hos", "hours_of_service"],
  ["/v1/trips/*/hours-plan", "hours_of_service"],
  ["/v1/scale-tickets", "scale_tickets"],
  ["/v1/loads/*/tracking", "tracking"],
  ["/v1/customers/*/tracking", "tracking"],
  ["/v1/tracking", "tracking"],
  ["/v1/facility-tips", "driver_tips"],
  ["/v1/trips/*/tips", "driver_tips"],
  ["/v1/trips/*/stops/*/tips", "driver_tips"],
];

const patterns = ROUTES.map(([path, feature]) => ({
  feature,
  pattern: new RegExp(`^${path.replaceAll("*", "[^/]+")}(?:/|$)`),
}));

// The feature a path belongs to, given as asked for or as declared.
export const featureOfPath = (path: string): Feature | undefined =>
  patterns.find((p) => p.pattern.test(path))?.feature;

// Writes to a feature that are taken while it is off, as method and path.
//
// Those whose handler asks for itself, because only some may be taken: a report
// or a review signed before the switch and sent after it is a record the law
// wants kept (src/inspections/routes.ts); taking a factor off is not using one
// (src/factoring/store.ts).
const ASKS_ITSELF = [
  "POST /v1/me/inspections",
  "POST /v1/me/inspections/*/review",
  "PUT /v1/customers/*/factoring",
  "PUT /v1/invoices/*/factoring",
];
// And those that only take something back. A load can't be cancelled while it is
// invoiced, nor a trip reopened while it is on a statement: whoever has to, need
// not switch anything on for it. The rest cuts off someone who was given access.
const TAKES_BACK = [
  "POST /v1/invoices/*/void",
  "DELETE /v1/invoices/*/payment",
  "POST /v1/invoices/*/adjustments/*/reverse",
  "POST /v1/payments/*/applications/*/reverse",
  "POST /v1/payments/*/refunds/*/reverse",
  "POST /v1/payments/*/void",
  "DELETE /v1/factoring/schedules/*/invoices/*",
  "POST /v1/factoring/schedules/*/invoices/*/reject",
  "POST /v1/factors/*/entries/*/reverse",
  "DELETE /v1/carrier-statements/*",
  "POST /v1/carrier-statements/*/void",
  "POST /v1/expenses/*/void",
  "POST /v1/driver-reimbursements/*/undo",
  "DELETE /v1/settlements/*",
  "POST /v1/settlements/*/reopen",
  "POST /v1/pay-adjustments/*/void",
  "DELETE /v1/settings/minimum-pay",
  "DELETE /v1/drivers/*/minimum-pay",
  "POST /v1/bonus-awards/*/undo",
  "POST /v1/maintenance/*/cancel",
  "POST /v1/scale-tickets/*/void",
  "DELETE /v1/loads/*/tracking/links/*",
  "DELETE /v1/loads/*/tracking/webhooks/*",
  "DELETE /v1/customers/*/tracking/contacts/*",
  "DELETE /v1/customers/*/tracking/webhooks/*",
];
export const TAKEN_WHILE_OFF: readonly string[] = [...ASKS_ITSELF, ...TAKES_BACK];
const taken = TAKEN_WHILE_OFF.map((rule) => new RegExp(`^${rule.replaceAll("*", "[^/]+")}$`));

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

// The feature a request may not be made without: a write to one, but for those
// above. Reading what a feature holds goes on while it is off.
export function featureAsked(method: string, path: string): Feature | undefined {
  if (READS.has(method)) return undefined;
  const bare = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  if (taken.some((rule) => rule.test(`${method} ${bare}`))) return undefined;
  return featureOfPath(bare);
}

// ---- which are off ----

// Since when each is off. Stored under one key as {"ifta": "2026-12-24T…Z"}; a
// feature with no entry is on, so a company that chose nothing has everything.
export type FeaturesOff = ReadonlyMap<Feature, Date>;
export const FEATURES_KEY = "features";

// A stored value as what is off. A name this release does not know says
// nothing; what needs a feature that is off is off as long as it is, also when
// a later release adds the need.
export function featuresOffFrom(stored: unknown): FeaturesOff {
  const off = new Map<Feature, Date>();
  if (stored === null || typeof stored !== "object") return off;
  for (const [name, since] of Object.entries(stored)) {
    const at = new Date(String(since));
    if (isFeature(name) && !Number.isNaN(at.getTime())) off.set(name, at);
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const f of FEATURE_NAMES) {
      const cause = needsOf(f).find((n) => off.has(n));
      if (cause === undefined || off.has(f)) continue;
      off.set(f, off.get(cause) as Date);
      grew = true;
    }
  }
  return off;
}
